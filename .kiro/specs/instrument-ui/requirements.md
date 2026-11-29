# Requirements Document

## Introduction

This spec covers the browser instrument of RungScope: a single-viewport, 1970s industrial bench instrument that wires the existing verification engine to an operator-facing UI. The engine itself (the PLC_Engine in `src/plc/`, the Model_Checker, Blame_Analyzer and Fuzzer in `src/verifier/`, and the Preset_Registry in `src/presets/`) is specified in the separate `plc-verifier` spec and is consumed here without modification.

The instrument has five regions: a top Bezel_Bar (preset selector, Verify, Fuzz, fix toggle, receipt export, audio mute, digest badge), a Plant_Panel (physical equipment indicators and a DANGER banner), a left Ladder_Panel (synchronized ladder rung diagram), a right CRT_Panel (Tektronix-style oscilloscope with a Cycle_Scrubber), and a bottom Diagnostic_Strip (causal blame, Proof Delta, fuzz telemetry).

Code lives under `src/ui/` (state controllers, layout functions, formatters, DOM wiring, audio), `src/crt/` (canvas oscilloscope renderer), `src/workers/` (the fuzz Web Worker and its message protocol), `src/style.css`, and `src/main.ts` (bootstrap). Tests live under `tests/ui/`, `tests/crt/`, and `tests/workers/`.

Design assumptions made explicit here:
- The Active_Timeline is the sequence of cycles the instrument displays. Cycle T=0 is the initial PLC_State before any Scan_Cycle. Cycle T=k (k >= 1) is the PLC_State after the k-th Scan_Cycle, with the Rung_Trace_Snapshot of trace step k-1. A timeline of length N therefore has N+1 selectable cycles (T=0..N). Because the engine bounds counterexamples by `maxDepth` 15 and the fuzzer by `maxLen` 15, N never exceeds 15.
- A fixed circuit has no counterexample of its own. To show it on the oscilloscope, the instrument replays the faulty circuit's counterexample Input_Vector sequence against the fixed circuit. That replay is the basis of the Proof Delta.
- `fuzzProgram` reports `runs`, `initialLength`, `shrunkLength`, and the shrunk trace only when it finishes; it exposes no progress callback. "Live" fuzz telemetry is therefore the worker lifecycle plus a main-thread elapsed-time counter, followed by the full result on completion.
- The instrument starts with audio muted, because audio is opt-in and a browser permits sound only after a user gesture.
- Manual editing of input values per cycle is out of scope. The instrument visualizes engine-produced traces (BFS counterexamples, fuzz counterexamples, and fixed-circuit replays).

## Glossary

- **Instrument_UI**: The complete browser application assembled by `src/main.ts` from the modules in `src/ui/`, `src/crt/`, and `src/workers/`.
- **Engine_API**: The public exports of `src/plc/index.ts`, `src/verifier/index.ts`, and `src/presets/index.ts`, including `PRESET_REGISTRY`, `verifyProgramBFS`, `DEFAULT_BOUNDS`, `fuzzProgram`, `replayTrace`, `analyzeBlame`, `evaluateInvariant`, `invariantTagRefs`, `renderInvariant`, and `circuitDigest`.
- **PLC_Engine, Model_Checker, Blame_Analyzer, Fuzzer, Preset_Registry, Preset, Program, Invariant, Counterexample_Trace, Rung_Trace_Snapshot, Verification_Receipt, Verdict, Blame_Report, Blame_Entry, Fuzz_Result, Circuit_Digest, Input_Vector, PLC_State, Scan_Cycle**: As defined in the `plc-verifier` spec glossary.
- **Variant**: One of the two Programs of a Preset, either `FAULTY` (`Preset.faulty`) or `FIXED` (`Preset.fixed`).
- **Active_Preset**: The Preset currently selected in the Preset_Selector.
- **Active_Program**: The Program of the Active_Preset for the current Variant.
- **Session_Controller**: The pure TypeScript state container in `src/ui/` that owns the Active_Preset, Variant, Active_Timeline, Verification_Results, Fuzz_Telemetry, and Proof_Delta, and exposes typed commands. It has no DOM imports.
- **Verification_Result**: The stored output of one successful `verifyProgramBFS` call for a given Preset and Variant: the Verification_Receipt, the Counterexample_Trace, and the Blame_Report when present.
- **Active_Timeline**: The Session_Controller's current Counterexample_Trace-shaped sequence of steps, together with its source label (`NONE`, `BFS`, `FUZZ`, or `FIXED_REPLAY`) and the Variant it belongs to.
- **Cycle**: An integer T in 0..N, where N is the length of the Active_Timeline.
- **Selected_Cycle**: The Cycle currently displayed by every region of the Instrument_UI.
- **Violating_Cycle**: A Cycle whose PLC_State makes `evaluateInvariant(invariant, state)` return `false`.
- **Timeline_Controller**: The pure TypeScript component in `src/ui/` that owns the Selected_Cycle and the playing flag, and implements Play, Pause, Step Back, Step Forward, click-to-scrub, and keyboard commands. It has no DOM imports.
- **Cycle_Scrubber**: The on-screen control group (T readout, range slider, Play/Pause, Step Back, Step Forward) bound to the Timeline_Controller.
- **Bezel_Bar**: The top region containing the Preset_Selector, Verify button, Fuzz button, Fix_Toggle, Export buttons, Mute_Toggle, and Digest_Badge.
- **Preset_Selector**: The control listing the Presets of the Preset_Registry.
- **Verify_Button**: The control labeled "Verify (BFS)".
- **Fuzz_Button**: The control labeled "Adversarial Fuzz (Live Shrink)".
- **Fix_Toggle**: The control labeled "Apply Interlock Fix" while the Variant is `FAULTY` and "Restore Faulty" while the Variant is `FIXED`.
- **Export_Buttons**: The two controls that download the Exported_Receipt as JSON and as Markdown.
- **Mute_Toggle**: The control that switches Audio_Engine output on and off.
- **Digest_Badge**: The Bezel_Bar element showing the Circuit_Digest of the Active_Program.
- **Plant_Panel**: The region showing Plant_Indicators and the Hazard_Banner.
- **Plant_Mapping**: The per-Preset table in `src/ui/` that maps tags to physical equipment names, state words, and indicator kinds.
- **Plant_Indicator**: One equipment indicator in the Plant_Panel, for example Safety Gate, Conveyor Motor, Heater, Over-Temp Sensor, Flow Valve, or E-Stop.
- **Hazard_Banner**: The red banner in the Plant_Panel reading "DANGER" while the Selected_Cycle is a Violating_Cycle.
- **Ladder_Panel**: The left region containing the Ladder_Canvas and the Ladder_Tooltip.
- **Ladder_Layout**: The pure function in `src/ui/` that converts a Program into a geometry of rails, wires, symbol boxes, and labels per Rung.
- **Ladder_Renderer**: The component that draws a Ladder_Layout and the energization of the Selected_Cycle onto the Ladder_Canvas.
- **Ladder_Canvas**: The HTML5 2D canvas inside the Ladder_Panel.
- **Ladder_Tooltip**: The hover text box showing the Plain_English_Description of the symbol under the pointer.
- **Plain_English_Describer**: The pure function in `src/ui/` that renders a Plain_English_Description for a Contact or Output_Instruction.
- **Plain_English_Description**: A sentence or compact sub-label that states what one ladder instruction does in everyday language, using the tag's Plant_Mapping label.
- **CRT_Panel**: The right region containing the CRT_Canvas and the Cycle_Scrubber.
- **CRT_Canvas**: The HTML5 2D canvas rendered by the CRT_Renderer.
- **CRT_Renderer**: The component in `src/crt/` that draws the graticule, waveforms, scanlines, playhead, and fault cursor.
- **Waveform_Layout**: The pure function in `src/crt/` that converts an Active_Timeline and Program into channels with square-wave polylines in unit coordinates.
- **Channel**: One waveform row of the CRT_Canvas, representing an input tag, a bit tag, or a Timer `DN` status bit.
- **Fault_Cursor**: The red vertical line on the CRT_Canvas marking the first Violating_Cycle of the Active_Timeline.
- **Playhead**: The vertical line on the CRT_Canvas marking the Selected_Cycle.
- **Diagnostic_Strip**: The bottom region containing the Blame_Readout, Proof_Delta_Banner, and Fuzz_Telemetry_Readout.
- **Blame_Readout**: The Diagnostic_Strip element showing the Blame_Report of the violating Active_Timeline.
- **Proof_Delta**: The pure data structure computed by the Session_Controller comparing the `FAULTY` and `FIXED` Verification_Receipts and the fixed-circuit replay of the faulty stimulus.
- **Proof_Delta_Banner**: The Diagnostic_Strip element presenting the Proof_Delta.
- **Fuzz_Worker**: The module Web Worker defined in `src/workers/fuzzWorker.ts` that runs `fuzzProgram`.
- **Fuzz_Protocol**: The typed request and response messages exchanged between the Fuzz_Client and the Fuzz_Worker, defined in `src/workers/protocol.ts`.
- **Fuzz_Client**: The component in `src/ui/` that creates the Fuzz_Worker, posts Fuzz_Protocol requests, and delivers responses to the Session_Controller.
- **Fuzz_Telemetry**: The Session_Controller state describing the fuzz run: status (`IDLE`, `RUNNING`, `VIOLATION_FOUND`, `NO_VIOLATION_FOUND`, `ERROR`), seed, planned runs, elapsed milliseconds, and the Fuzz_Result fields when finished.
- **Fuzz_Telemetry_Readout**: The Diagnostic_Strip element displaying the Fuzz_Telemetry.
- **Audio_Engine**: The component in `src/ui/` that synthesizes relay clicks and the alarm tone with the Web Audio API.
- **Audio_Cue**: One of `NONE`, `RELAY_CLICK`, or `ALARM`, chosen by the pure function `decideAudioCue`.
- **Receipt_Formatter**: The pure module in `src/ui/` that builds, serializes, and parses the Exported_Receipt.
- **Exported_Receipt**: The record built from a Verification_Result, the Active_Preset, the Variant, and optional Fuzz_Telemetry and Proof_Delta, serialized as JSON or Markdown for download.
- **Receipt_JSON**: The JSON serialization of the Exported_Receipt.
- **Receipt_Markdown**: The Markdown serialization of the Exported_Receipt.
- **Clock**: The injectable time source (`now(): number` in milliseconds) used by the UI for elapsed-time telemetry and playback.
- **Playback_Rate**: The Timeline_Controller's constant of 4 Cycles per second (250 ms per Cycle).
- **Reference_Viewport**: A browser viewport of 1280 by 720 CSS pixels.

## Requirements

### Requirement 1: Single-Viewport Instrument Shell

**User Story:** As a user opening RungScope, I want the whole workflow visible on one screen styled like a 1970s bench instrument, so that I can see cause, effect, and proof without scrolling.

#### Acceptance Criteria

1. WHEN the page loads, THE Instrument_UI SHALL mount the Bezel_Bar, Plant_Panel, Ladder_Panel, CRT_Panel, and Diagnostic_Strip into the `#app` element of `index.html`.
2. WHEN the page loads, THE Instrument_UI SHALL select the first Preset of the Preset_Registry, set the Variant to `FAULTY`, set the Active_Timeline source to `NONE`, and set the Selected_Cycle to T=0.
3. WHILE the viewport is at least the Reference_Viewport, THE Instrument_UI SHALL display all five regions without a page-level scrollbar.
4. WHILE the viewport is smaller than the Reference_Viewport, THE Instrument_UI SHALL allow the page to scroll vertically instead of clipping any region.
5. THE Instrument_UI SHALL style the bezel with `#14171a` and `#1c2126`, the CRT glass with `#06110a`, phosphor traces with `#39ff14`, the dim graticule with `#1f8f3a`, warnings with `#ffb000`, and faults with `#ff3b30`, all declared in `src/style.css`.
6. THE Instrument_UI SHALL be built from TypeScript DOM code and native Canvas 2D, and `package.json` SHALL declare `fast-check` as its only runtime dependency.
7. THE Instrument_UI SHALL load all fonts, scripts, and styles from the built bundle, with zero network requests to other origins.
8. IF the `#app` element is missing from the document, THEN THE Instrument_UI SHALL throw an Error whose message names `#app`.
9. IF the browser cannot provide a 2D context for the Ladder_Canvas or the CRT_Canvas, THEN THE Instrument_UI SHALL display a text message in that panel naming the unavailable canvas and keep every other region operational.

### Requirement 2: Preset Selection and Interlock Fix Toggle

**User Story:** As a user, I want to pick one of the three industrial circuits and flip between the faulty and fixed version, so that I can see the hazard and its cure on the same instrument.

#### Acceptance Criteria

1. THE Preset_Selector SHALL list every Preset of the Preset_Registry in registry order, labeled with `Preset.meta.title`.
2. WHEN the user selects a Preset, THE Session_Controller SHALL set the Active_Preset to the selection, set the Variant to `FAULTY`, set the Selected_Cycle to T=0, clear the Active_Timeline to source `NONE`, clear the Fuzz_Telemetry to `IDLE`, and clear the Proof_Delta.
3. WHEN the user selects a Preset while a fuzz run is in progress, THE Session_Controller SHALL cancel that fuzz run before applying the selection.
4. WHEN the user activates the Fix_Toggle while the Variant is `FAULTY`, THE Session_Controller SHALL set the Variant to `FIXED` and set the Selected_Cycle to T=0.
5. WHEN the user activates the Fix_Toggle while the Variant is `FIXED`, THE Session_Controller SHALL set the Variant to `FAULTY` and set the Selected_Cycle to T=0.
6. WHILE the Variant is `FAULTY`, THE Fix_Toggle SHALL display the label "Apply Interlock Fix".
7. WHILE the Variant is `FIXED`, THE Fix_Toggle SHALL display the label "Restore Faulty".
8. WHEN the user activates the Fix_Toggle while a fuzz run is in progress, THE Session_Controller SHALL cancel that fuzz run before changing the Variant.
9. THE Bezel_Bar SHALL display the `Preset.meta.hazard` text of the Active_Preset, and WHILE the Variant is `FIXED`, THE Bezel_Bar SHALL additionally display the `Preset.meta.fix` text.

### Requirement 3: Live Circuit Digest Badge

**User Story:** As an auditor, I want the circuit's SHA-256 digest always visible, so that I can tell exactly which circuit version the displayed evidence belongs to.

#### Acceptance Criteria

1. THE Digest_Badge SHALL display the first 12 characters of `circuitDigest(Active_Program)`.
2. THE Digest_Badge SHALL expose the full 64-character Circuit_Digest as its tooltip text and as its accessible name.
3. WHEN the Active_Preset or the Variant changes, THE Digest_Badge SHALL display the Circuit_Digest of the new Active_Program in the same render pass as the change.
4. THE Digest_Badge SHALL identify the Variant with the text `FAULTY` or `FIXED` next to the digest.

### Requirement 4: BFS Verification Action

**User Story:** As a user, I want one button that runs the bounded model checker on the displayed circuit, so that I can get a verdict and a counterexample.

#### Acceptance Criteria

1. WHEN the user activates the Verify_Button, THE Session_Controller SHALL call `verifyProgramBFS(Active_Program, Active_Preset.invariant, DEFAULT_BOUNDS)` on the main thread and store a successful result as the Verification_Result for the Active_Preset and Variant.
2. WHEN a Verification_Result is stored, THE Diagnostic_Strip SHALL display its Verdict, `exploredStates`, `depthReached`, `elapsedMs`, and the Invariant string.
3. WHEN a stored Verification_Receipt has `truncated` equal to `true`, THE Diagnostic_Strip SHALL display the Verdict `BOUNDED_SAFE` in amber together with the `boundHit` reason and the `maxDepth` and `maxStates` values.
4. WHEN a stored Verification_Result has Verdict `VIOLATION` and the Variant is `FAULTY`, THE Session_Controller SHALL set the Active_Timeline to the Counterexample_Trace with source `BFS` and set the Selected_Cycle to T=0.
5. WHEN a stored Verification_Result has Verdict `SAFE` or `BOUNDED_SAFE`, THE Session_Controller SHALL leave the Active_Timeline and the Selected_Cycle unchanged.
6. IF `verifyProgramBFS` returns `ok: false`, THEN THE Diagnostic_Strip SHALL display the validation error codes and messages and THE Session_Controller SHALL leave the Active_Timeline and every stored Verification_Result unchanged.
7. IF `verifyProgramBFS` throws, THEN THE Diagnostic_Strip SHALL display the thrown error message and THE Session_Controller SHALL leave the Active_Timeline and every stored Verification_Result unchanged.
8. THE Session_Controller SHALL store Verification_Results keyed by Preset id and Variant, so that switching Variants and returning shows the earlier result for the same Preset without a new call.

### Requirement 5: Plant Status Panel and DANGER Banner

**User Story:** As a non-PLC user, I want to see the physical machine's state in plain English with a loud danger banner, so that I grasp the hazard in seconds.

#### Acceptance Criteria

1. THE Plant_Panel SHALL display one Plant_Indicator for each entry of the Plant_Mapping of the Active_Preset, each showing a plain-English equipment name and a state word.
2. THE Plant_Mapping SHALL include a Plant_Indicator named "Safety Gate" and a Plant_Indicator named "Conveyor Motor" for the conveyor Preset, "Over-Temp Sensor", "Heater", and "Flow Valve" for the thermal Preset, and "E-Stop" and a motor indicator for the E-stop Preset.
3. THE Plant_Mapping SHALL include a Plant_Indicator for every tag referenced by the Invariant of each Preset, as returned by `invariantTagRefs`.
4. THE Plant_Panel SHALL derive each Plant_Indicator state from the PLC_State of the Selected_Cycle, using the initial PLC_State when the Selected_Cycle is T=0.
5. WHILE the Selected_Cycle is a Violating_Cycle, THE Hazard_Banner SHALL display the word "DANGER" in `#ff3b30` together with the `Preset.meta.consequence` text of the Active_Preset.
6. WHILE the Selected_Cycle is a Violating_Cycle, THE Plant_Panel SHALL mark each Plant_Indicator whose tag appears in `invariantTagRefs(Active_Preset.invariant)` with a danger state and the text "DANGER".
7. WHILE the Selected_Cycle is not a Violating_Cycle, THE Hazard_Banner SHALL display the text "NO HAZARD AT THIS CYCLE" in the phosphor-green palette.
8. FOR ALL Programs, Invariants, and Active_Timelines, THE Hazard_Banner SHALL read "DANGER" at a Cycle exactly when `evaluateInvariant` returns `false` for the PLC_State of that Cycle (danger-iff-violation property).
9. THE Plant_Panel SHALL convey every Plant_Indicator state by text as well as by color.

### Requirement 6: Ladder Rung Diagram Layout

**User Story:** As a controls engineer, I want the ladder drawn like a real relay diagram with the classic symbols, so that I can recognize the circuit I am verifying.

#### Acceptance Criteria

1. THE Ladder_Layout SHALL place the Rungs of the Active_Program top to bottom in `Program.rungs` order, between a left power rail and a right power rail.
2. THE Ladder_Layout SHALL place the Contacts of each series path left to right in program order and stack the paths of each Branch vertically, joined by vertical connector wires on both sides.
3. THE Ladder_Layout SHALL place the Output_Instructions of each Rung at the right end of the Rung, stacked in listed order.
4. THE Ladder_Renderer SHALL draw `XIC` as `] [`, `XIO` as `]/[`, `OTE` as `( )`, `OTL` as `(L)`, `OTU` as `(U)`, and `TON` as a labeled box.
5. THE Ladder_Renderer SHALL draw each TON box with the Timer name and the text `ACC` and `PRE` followed by the accumulator value and the preset value.
6. THE Ladder_Renderer SHALL draw the mnemonic, the tag name, and a compact Plain_English_Description sub-label for every Contact and Output_Instruction.
7. THE Ladder_Renderer SHALL draw the Rung index and Rung id at the left of each Rung.
8. FOR ALL valid Programs, THE Ladder_Layout SHALL produce exactly one symbol box per Contact and one per Output_Instruction, and no two symbol boxes SHALL overlap (layout completeness and non-overlap property).
9. FOR ALL valid Programs, THE Ladder_Layout SHALL list the Contact symbol boxes of each Rung in the same depth-first, left-to-right order as the `contacts` array of the corresponding `RungTraceEntry`.
10. THE Ladder_Layout SHALL return identical geometry for identical Programs.
11. WHILE the Ladder_Layout height exceeds the Ladder_Panel height, THE Ladder_Panel SHALL scroll vertically inside its own region.
12. THE Ladder_Renderer SHALL scale the Ladder_Canvas backing store by `window.devicePixelRatio`.

### Requirement 7: Ladder Energization and Fault Highlighting

**User Story:** As a user scrubbing through cycles, I want the ladder to glow green where power flows and red where the fault is, so that I can see the failure happen rung by rung.

#### Acceptance Criteria

1. WHEN the Selected_Cycle is T=k with k >= 1, THE Ladder_Renderer SHALL read the Rung_Trace_Snapshot of Active_Timeline step k-1.
2. WHEN the Selected_Cycle is T=0, THE Ladder_Renderer SHALL draw every Contact, wire, and Output_Instruction de-energized, draw each TON with ACC 0, and draw the left power rail energized.
3. THE Ladder_Renderer SHALL draw each Contact in phosphor green `#39ff14` with glow when the `energized` field of its `ContactTrace` is `true`, and in the dim green `#1f8f3a` otherwise.
4. THE Ladder_Renderer SHALL draw a wire segment in phosphor green when power reaches that segment, where power reaches a series element when every preceding series element in its path is energized and the enclosing Branch input is powered.
5. THE Ladder_Renderer SHALL draw the right power rail segment of a Rung in phosphor green when the `condition` of its `RungTraceEntry` is `true`.
6. THE Ladder_Renderer SHALL draw an `OTE` in phosphor green when its `after.bit` is 1, an `OTL` or `OTU` in phosphor green when the `condition` of its Rung is `true`, and a `TON` in phosphor green when its `after.EN` is 1.
7. THE Ladder_Renderer SHALL draw each TON `ACC` value from `after.acc` of its `OutputTrace` and each `PRE` value from `TimerDecl.preset`.
8. WHILE the Selected_Cycle is a Violating_Cycle, THE Ladder_Renderer SHALL draw in `#ff3b30` the Rung label and the output coil of every Rung named by a `BlameEntry` of the current Blame_Report whose `rungIndex` is at least 0.
9. WHILE the Selected_Cycle is a Violating_Cycle, THE Ladder_Renderer SHALL draw in `#ff3b30` each Contact listed in the `contacts` field of those `BlameEntry` records.
10. WHEN the Selected_Cycle changes, THE Ladder_Renderer SHALL redraw the Ladder_Canvas before the next animation frame completes.
11. THE Ladder_Panel SHALL expose a visually hidden text summary naming the Selected_Cycle, the total cycle count, and the ids of the Rungs whose `condition` is `true`, updated on every Selected_Cycle change.

### Requirement 8: Plain-English Instruction Descriptions

**User Story:** As a newcomer to PLCs, I want every ladder instruction explained in everyday words, so that I can follow the logic without knowing the mnemonics.

#### Acceptance Criteria

1. THE Plain_English_Describer SHALL return, for each Contact kind and Output_Instruction opcode, a sentence stating: for `XIC`, that power passes while the tag is ON; for `XIO`, that power passes while the tag is OFF; for `OTE`, that the tag is turned ON while the rung has power and OFF otherwise; for `OTL`, that the tag is latched ON when the rung has power and stays ON until unlatched; for `OTU`, that the tag is unlatched OFF when the rung has power and is otherwise unchanged; for `TON`, that the timer counts one scan per cycle while the rung has power, reports done after PRE scans, and resets to zero when power is lost.
2. THE Plain_English_Describer SHALL refer to each tag by its Plant_Mapping label when the Plant_Mapping has an entry for the tag, and by the tag name with underscores replaced by spaces otherwise.
3. WHEN a Timer status bit is referenced, THE Plain_English_Describer SHALL name the status bit as "enabled" for `EN`, "timing" for `TT`, and "done" for `DN`.
4. WHEN the pointer is over a symbol box of the Ladder_Canvas, THE Ladder_Panel SHALL display a Ladder_Tooltip containing the mnemonic, the Plain_English_Description, and the value of the referenced tag at the Selected_Cycle.
5. WHEN the pointer leaves all symbol boxes of the Ladder_Canvas, THE Ladder_Panel SHALL hide the Ladder_Tooltip.
6. FOR ALL Contacts and Output_Instructions, THE Plain_English_Describer SHALL return identical text for identical inputs and SHALL return a non-empty string.

### Requirement 9: CRT Oscilloscope Renderer

**User Story:** As a user, I want a phosphor-green oscilloscope trace of the circuit's signals, so that I can read the timing of inputs, coils, and timers like a bench instrument.

#### Acceptance Criteria

1. THE CRT_Renderer SHALL size the CRT_Canvas backing store to the CSS size multiplied by `window.devicePixelRatio`, rounded to whole pixels, and scale the 2D context so drawing uses CSS pixel units.
2. WHEN the CRT_Canvas CSS size or `window.devicePixelRatio` changes, THE CRT_Renderer SHALL resize the backing store and redraw.
3. THE CRT_Renderer SHALL draw a graticule of 10 horizontal and 8 vertical major divisions in `#1f8f3a` on a `#06110a` background.
4. THE Waveform_Layout SHALL produce one Channel for each input tag of the Active_Program, one for each bit tag, and one for each Timer `DN` status bit, in that order, each labeled with the tag's Plant_Mapping label or its tag name.
5. THE Waveform_Layout SHALL give each Channel one square-wave polyline over Cycles T=0..N, holding the value of the PLC_State at Cycle T across the full width of column T, with a vertical edge at each column boundary where the value changes.
6. THE Waveform_Layout SHALL read each Channel value from the PLC_State of the Active_Timeline, using the initial PLC_State at T=0, and use the `inputImage` for input tags, `bits` for bit tags, and `timers[name].DN` for Timers.
7. THE CRT_Renderer SHALL draw each Channel polyline in `#39ff14` with a phosphor glow.
8. THE CRT_Renderer SHALL draw horizontal scanlines with an alpha of at most 0.15 over the CRT_Canvas.
9. THE CRT_Renderer SHALL draw the Playhead at the column of the Selected_Cycle.
10. WHEN the Active_Timeline contains a Violating_Cycle, THE CRT_Renderer SHALL draw the Fault_Cursor in `#ff3b30` at the column of the first Violating_Cycle, whether or not the Selected_Cycle equals that Cycle.
11. WHILE the Timeline_Controller playing flag is set, THE CRT_Renderer SHALL draw a brighter sweep head at the Playhead with a fading trail.
12. THE CRT_Renderer SHALL schedule redraws with `requestAnimationFrame` and SHALL keep scheduling them while the Fuzz_Telemetry status is `RUNNING`.
13. FOR ALL Active_Timelines of length N, THE Waveform_Layout SHALL produce polylines whose x extent spans exactly N+1 columns, with every vertex x-coordinate within 0 and N+1 and every y-coordinate within the Channel's row (polyline bounds property).
14. THE Waveform_Layout SHALL return identical channels for identical Programs and Active_Timelines.
15. THE CRT_Panel SHALL display all N+1 Cycle columns without horizontal scrolling for every N from 0 to 15.

### Requirement 10: Cycle Scrubber and Playback

**User Story:** As a user, I want to play, pause, step, click, and arrow-key through the cycles, so that I can pinpoint the exact scan where the fault occurs.

#### Acceptance Criteria

1. THE Cycle_Scrubber SHALL display the text "T = t / N" for the Selected_Cycle t and the Active_Timeline length N, and a range slider over 0..N bound to the Selected_Cycle.
2. THE Timeline_Controller SHALL keep the Selected_Cycle an integer between 0 and N inclusive after every command (bounds invariant).
3. WHEN Step Forward is commanded and the Selected_Cycle is below N, THE Timeline_Controller SHALL increase the Selected_Cycle by 1 and clear the playing flag.
4. WHEN Step Back is commanded and the Selected_Cycle is above 0, THE Timeline_Controller SHALL decrease the Selected_Cycle by 1 and clear the playing flag.
5. WHEN Step Forward is commanded at T=N or Step Back is commanded at T=0, THE Timeline_Controller SHALL leave the Selected_Cycle unchanged.
6. WHEN Play is commanded and the Selected_Cycle is below N, THE Timeline_Controller SHALL set the playing flag.
7. WHEN Play is commanded and the Selected_Cycle equals N and N is above 0, THE Timeline_Controller SHALL set the Selected_Cycle to T=0 and set the playing flag.
8. WHILE the playing flag is set, THE Timeline_Controller SHALL advance the Selected_Cycle by one for every 250 ms of accumulated tick time, computed from the delta values passed to `tick`, and SHALL advance by several Cycles when one delta covers several periods.
9. WHEN the Selected_Cycle reaches N during playback, THE Timeline_Controller SHALL clear the playing flag and discard the remaining accumulated tick time.
10. WHEN Pause is commanded, THE Timeline_Controller SHALL clear the playing flag.
11. WHEN the user clicks the CRT_Canvas at horizontal position x inside the plot area, THE Timeline_Controller SHALL set the Selected_Cycle to the column index floor((x - plotLeft) / columnWidth) clamped to 0..N, and clear the playing flag.
12. WHEN the user presses the Right Arrow key, THE Instrument_UI SHALL command Step Forward and suppress the browser default for that key event.
13. WHEN the user presses the Left Arrow key, THE Instrument_UI SHALL command Step Back and suppress the browser default for that key event.
14. WHILE keyboard focus is in a select element, text input, or textarea, THE Instrument_UI SHALL leave Left Arrow and Right Arrow key events to that element.
15. WHILE N equals 0, THE Cycle_Scrubber SHALL disable Play, Step Back, Step Forward, and the range slider.
16. WHEN the Active_Timeline is replaced, THE Timeline_Controller SHALL set the Selected_Cycle to T=0 and clear the playing flag.
17. FOR ALL Timeline_Controller states and every command sequence, a Step Forward immediately followed by a Step Back from a Selected_Cycle below N SHALL restore the original Selected_Cycle (step round-trip property).
18. THE Timeline_Controller SHALL take every time input as an argument and SHALL read no wall-clock source.

### Requirement 11: Active Timeline Sources

**User Story:** As a user, I want the scope to always show a meaningful, engine-generated trace for whichever circuit is displayed, so that the faulty and fixed circuits can be compared on identical stimulus.

#### Acceptance Criteria

1. WHILE the Active_Timeline source is `NONE`, THE Instrument_UI SHALL display the initial PLC_State of the Active_Program at T=0 with N equal to 0.
2. WHEN the Variant is `FAULTY` and the user runs Verify with Verdict `VIOLATION`, THE Session_Controller SHALL set the Active_Timeline to the BFS Counterexample_Trace (see Requirement 4).
3. WHEN a fuzz run finishes with outcome `VIOLATION` for the current Variant, THE Session_Controller SHALL set the Active_Timeline to the shrunk trace of the Fuzz_Result with source `FUZZ` and set the Selected_Cycle to T=0.
4. WHEN a fuzz run finishes with outcome `NO_VIOLATION_FOUND`, THE Session_Controller SHALL leave the Active_Timeline and the Selected_Cycle unchanged.
5. WHEN the Variant becomes `FIXED` and a faulty Counterexample_Trace exists for the Active_Preset, THE Session_Controller SHALL set the Active_Timeline to `replayTrace(Preset.fixed, inputs)` with source `FIXED_REPLAY`, where `inputs` is the sequence of `input` fields of that faulty Counterexample_Trace.
6. WHEN the Variant becomes `FIXED` and no faulty Counterexample_Trace exists for the Active_Preset, THE Session_Controller SHALL first run `verifyProgramBFS` on `Preset.faulty` with `DEFAULT_BOUNDS` and then apply criterion 5 when the Verdict is `VIOLATION`.
7. WHEN the Variant becomes `FAULTY` and a faulty Counterexample_Trace exists for the Active_Preset, THE Session_Controller SHALL set the Active_Timeline to that Counterexample_Trace with its original source.
8. THE Session_Controller SHALL remember the most recent faulty Counterexample_Trace per Preset, with the most recent finding of `BFS` or `FUZZ` replacing earlier ones.
9. THE Session_Controller SHALL obtain every Active_Timeline step from `verifyProgramBFS`, `fuzzProgram`, or `replayTrace`, and SHALL compute no PLC_State or Rung_Trace_Snapshot itself.
10. FOR ALL Presets, replaying the faulty Counterexample_Trace inputs against `Preset.faulty` SHALL end in a Violating_Cycle, and replaying them against `Preset.fixed` SHALL produce an Active_Timeline of equal length (stimulus-equivalence property).

### Requirement 12: Causal Blame Readout

**User Story:** As a user, I want a deterministic plain-English explanation of why the invariant broke, so that I understand the root cause without reading the ladder.

#### Acceptance Criteria

1. WHILE the Active_Timeline is a violating trace of the current Variant, THE Blame_Readout SHALL display the `summary` text of the Blame_Report and one line per `BlameEntry` showing its `sentence`, in the order returned by `analyzeBlame`.
2. WHEN the Active_Timeline source is `BFS`, THE Session_Controller SHALL use the `blame` field of the stored Verification_Result.
3. WHEN the Active_Timeline source is `FUZZ`, THE Session_Controller SHALL compute the Blame_Report with `analyzeBlame(trace, Active_Preset.invariant)`.
4. WHILE the Active_Timeline source is `NONE`, THE Blame_Readout SHALL display the text "No violation recorded. Run Verify (BFS) or Adversarial Fuzz."
5. WHILE the Active_Timeline source is `FIXED_REPLAY` and no Cycle of the Active_Timeline is a Violating_Cycle, THE Blame_Readout SHALL display the text "Invariant holds in all N cycles of the replayed stimulus", with the Invariant string from `renderInvariant` and N replaced by the timeline length.
6. THE Blame_Readout SHALL display Blame_Report text exactly as produced by the Blame_Analyzer, with no rewording.
7. WHEN the Selected_Cycle is a Violating_Cycle, THE Blame_Readout SHALL mark the readout as active with a red border.

### Requirement 13: Faulty-vs-Fixed Proof Delta

**User Story:** As a reviewer, I want a side-by-side proof that the fix removes the violation, so that I can trust the fix rather than just see a green light.

#### Acceptance Criteria

1. WHEN the user activates the Fix_Toggle to set the Variant to `FIXED`, THE Session_Controller SHALL ensure a Verification_Result exists for both Variants of the Active_Preset, running `verifyProgramBFS` with `DEFAULT_BOUNDS` for each missing one, and SHALL compute the Proof_Delta.
2. THE Proof_Delta SHALL contain, for each Variant, the Verdict, the Circuit_Digest, `exploredStates`, `depthReached`, `boundHit`, and `counterexampleLength`, plus the replay result for the faulty stimulus on the fixed Program as either "holds in all N cycles" or "violated at cycle k".
3. WHILE the Variant is `FIXED` and a Proof_Delta exists, THE Proof_Delta_Banner SHALL display both Variants' Verdict, shortened digest, explored states, depth reached, and counterexample length, and the replay result.
4. WHILE the faulty Verdict is `VIOLATION` and the fixed Verdict is `SAFE` or `BOUNDED_SAFE` and the replay holds in all cycles, THE Proof_Delta_Banner SHALL display the heading "FIX HOLDS" in phosphor green.
5. WHILE the fixed Verdict is `BOUNDED_SAFE`, THE Proof_Delta_Banner SHALL display the explored bound `maxDepth` and `maxStates` of the fixed Verification_Receipt next to the heading.
6. WHILE the fixed Verdict is `VIOLATION` or the replay reports a violation, THE Proof_Delta_Banner SHALL display the heading "FIX FAILS" in `#ff3b30`.
7. WHILE the Variant is `FAULTY`, THE Proof_Delta_Banner SHALL be hidden.
8. WHEN the Active_Preset changes, THE Session_Controller SHALL clear the Proof_Delta.
9. THE Session_Controller SHALL compute the Proof_Delta with a pure function `computeProofDelta(faultyResult, fixedResult, replayTimeline, invariant)` that uses no clock and no randomness.
10. FOR ALL Presets, THE Proof_Delta computed twice from identical inputs SHALL be equal (determinism property), with `elapsedMs` excluded from the Proof_Delta.

### Requirement 14: Off-Thread Fuzzing

**User Story:** As a user, I want adversarial fuzzing to run in the background, so that the oscilloscope animation never stutters while the fuzzer searches and shrinks.

#### Acceptance Criteria

1. THE Fuzz_Worker SHALL be a module Web Worker created by `new Worker(new URL('../workers/fuzzWorker.ts', import.meta.url), { type: 'module' })` from the Fuzz_Client.
2. THE Fuzz_Worker SHALL call `fuzzProgram` and SHALL be the only module outside tests that imports `fuzzProgram` from the Engine_API.
3. THE Fuzz_Protocol SHALL define typed messages: a request carrying `requestId`, `program`, `invariant`, and `config`; and responses `started`, `result` (carrying a `FuzzResult` or `FuzzErrorResult`), and `failure` (carrying an error message), each carrying the same `requestId`.
4. WHEN the user activates the Fuzz_Button, THE Fuzz_Client SHALL post a request with the Active_Program, the Active_Preset Invariant, and a config of seed 42, `DEFAULT_FUZZ_RUNS` runs, and `DEFAULT_FUZZ_MAX_LEN` maximum length, and THE Session_Controller SHALL set the Fuzz_Telemetry status to `RUNNING`.
5. WHEN the Fuzz_Client receives a response whose `requestId` differs from the latest request, THE Fuzz_Client SHALL discard the response.
6. WHEN the Fuzz_Client cancels a run, THE Fuzz_Client SHALL terminate the Fuzz_Worker and create a new one on the next request.
7. WHILE the Fuzz_Telemetry status is `RUNNING`, THE Fuzz_Button SHALL be disabled.
8. IF the Fuzz_Worker posts a `failure` response or raises an error event, THEN THE Session_Controller SHALL set the Fuzz_Telemetry status to `ERROR` and THE Fuzz_Telemetry_Readout SHALL display the error message.
9. IF the browser cannot construct a module Web Worker, THEN THE Fuzz_Telemetry_Readout SHALL display the text "Fuzzing unavailable: module Web Workers are not supported" and THE Fuzz_Client SHALL keep the Fuzz_Button disabled, so that `fuzzProgram` never runs on the main thread.
10. IF the Fuzz_Worker returns a `FuzzErrorResult`, THEN THE Fuzz_Telemetry_Readout SHALL display each validation error code and message.
11. THE Instrument_UI SHALL import `fuzzProgram` in no module of `src/main.ts`, `src/ui/`, or `src/crt/`.
12. WHILE the Fuzz_Telemetry status is `RUNNING`, THE Instrument_UI SHALL continue to process Cycle_Scrubber commands and CRT_Renderer redraws.

### Requirement 15: Fuzz Telemetry Readout

**User Story:** As a user, I want to watch the fuzzer run and then see how far it shrank the counterexample, so that I can judge how minimal the reproduction is.

#### Acceptance Criteria

1. WHILE the Fuzz_Telemetry status is `RUNNING`, THE Fuzz_Telemetry_Readout SHALL display the text "FUZZING", the seed, the planned runs, and the elapsed milliseconds measured by the Clock since the request was posted, refreshed at least every 100 ms.
2. WHEN a `result` response with outcome `VIOLATION` arrives, THE Session_Controller SHALL set the Fuzz_Telemetry status to `VIOLATION_FOUND` and store `seed`, `runs`, `initialLength`, `shrunkLength`, and the elapsed milliseconds.
3. WHILE the Fuzz_Telemetry status is `VIOLATION_FOUND`, THE Fuzz_Telemetry_Readout SHALL display the seed, the runs executed, the text "shrunk initialLength → shrunkLength cycles" with both numbers, and the elapsed milliseconds.
4. WHEN a `result` response with outcome `NO_VIOLATION_FOUND` arrives, THE Session_Controller SHALL set the Fuzz_Telemetry status to `NO_VIOLATION_FOUND` and store `seed`, `runs`, and the elapsed milliseconds.
5. WHILE the Fuzz_Telemetry status is `NO_VIOLATION_FOUND`, THE Fuzz_Telemetry_Readout SHALL display the text "No violation found" with the seed and the runs executed.
6. WHILE the Fuzz_Telemetry status is `IDLE`, THE Fuzz_Telemetry_Readout SHALL display the text "Fuzzer idle" and the configured seed.
7. WHEN the Active_Preset or the Variant changes, THE Session_Controller SHALL set the Fuzz_Telemetry status to `IDLE`.
8. FOR ALL identical Programs, Invariants, and seeds, THE Fuzz_Telemetry SHALL contain identical `runs`, `initialLength`, and `shrunkLength` values, and only `elapsedMs` MAY differ (telemetry determinism property).
9. THE Fuzz_Telemetry elapsed time SHALL be computed by subtracting two readings of the injectable Clock.

### Requirement 16: Tactile Audio

**User Story:** As a user, I want optional relay clicks and an alarm tone, so that cycle stepping feels like a real relay rack and a violation is audible.

#### Acceptance Criteria

1. WHEN the page loads, THE Audio_Engine SHALL be muted and SHALL NOT have created an `AudioContext`.
2. THE Mute_Toggle SHALL display the current state as text ("Sound: OFF" or "Sound: ON") and expose it through `aria-pressed`.
3. WHEN the user activates the Mute_Toggle to unmute, THE Audio_Engine SHALL create or resume its `AudioContext` inside that click handler.
4. THE Audio_Engine SHALL select an Audio_Cue by the pure function `decideAudioCue(previousCycle, nextCycle, violatingAtNext, muted)`.
5. WHEN the Selected_Cycle changes to a different Cycle that is not a Violating_Cycle and `muted` is `false`, THE `decideAudioCue` function SHALL return `RELAY_CLICK`.
6. WHEN the Selected_Cycle changes to a Violating_Cycle from a different Cycle and `muted` is `false`, THE `decideAudioCue` function SHALL return `ALARM`.
7. WHILE `muted` is `true` or the Selected_Cycle is unchanged, THE `decideAudioCue` function SHALL return `NONE`.
8. WHEN `decideAudioCue` returns `RELAY_CLICK`, THE Audio_Engine SHALL synthesize one click no longer than 40 ms with a peak gain of at most 0.1.
9. WHEN `decideAudioCue` returns `ALARM`, THE Audio_Engine SHALL synthesize one low buzz tone no longer than 600 ms with a fundamental frequency between 80 Hz and 240 Hz and a peak gain of at most 0.15.
10. THE Audio_Engine SHALL synthesize both cues from oscillators and gain nodes, with zero audio asset files or network requests.
11. IF the browser provides no `AudioContext` constructor, THEN THE Mute_Toggle SHALL be disabled and show the title text "Audio unavailable".

### Requirement 17: Verification Receipt Export

**User Story:** As an auditor, I want to download the verification receipt as JSON and Markdown, so that I can attach the proof to a review or a ticket.

#### Acceptance Criteria

1. THE Export_Buttons SHALL be labeled "Export Receipt (JSON)" and "Export Receipt (Markdown)".
2. WHILE no Verification_Result exists for the Active_Preset and Variant, THE Export_Buttons SHALL be disabled.
3. WHEN the user activates an Export_Button, THE Receipt_Formatter SHALL build an Exported_Receipt from the Verification_Result of the Active_Preset and Variant and, when present, the Fuzz_Telemetry and the Proof_Delta.
4. THE Exported_Receipt SHALL contain a `schemaVersion` of 1, the Preset id and title, the Variant, the full 64-character Circuit_Digest, the Verdict, the rendered Invariant, `exploredStates`, `depthReached`, `maxDepth`, `maxStates`, `boundHit`, `truncated`, `counterexampleLength`, `elapsedMs`, the counterexample Input_Vector sequence, and the Blame_Report summary.
5. WHERE Fuzz_Telemetry with a finished status exists for the Active_Preset and Variant, THE Exported_Receipt SHALL additionally contain `seed`, `runs`, `initialLength`, and `shrunkLength`.
6. WHERE a Proof_Delta exists, THE Exported_Receipt SHALL additionally contain the Proof_Delta fields.
7. THE Receipt_Formatter SHALL serialize the Receipt_JSON with a fixed key order, 2-space indentation, and a trailing newline.
8. THE Receipt_Formatter SHALL serialize the Receipt_Markdown with a top-level heading naming the Preset and Variant, a table of the receipt fields, a counterexample table with one row per Cycle and one column per input tag, and the Blame_Report summary as a paragraph.
9. THE Receipt_Formatter SHALL be the pretty printer for the Receipt_JSON, and THE Receipt_Formatter SHALL provide `parseReceiptJson`, which parses Receipt_JSON text into an Exported_Receipt or returns a descriptive error naming the first invalid field.
10. FOR ALL valid Exported_Receipts, `parseReceiptJson(formatReceiptJson(receipt))` SHALL return an Exported_Receipt equal to the original (round-trip property).
11. IF the text passed to `parseReceiptJson` is not valid JSON or lacks a required field or has a field of the wrong type, THEN THE `parseReceiptJson` function SHALL return an error result and throw no exception.
12. FOR ALL Exported_Receipts, formatting twice SHALL produce identical strings, and the Receipt_Formatter SHALL read no clock and add no export timestamp (determinism property).
13. THE Instrument_UI SHALL name downloaded files `rungscope-receipt-<presetId>-<variant>-<first 12 digest characters>.json` and `.md`, with `<variant>` in lowercase.
14. WHEN the user activates an Export_Button, THE Instrument_UI SHALL download the content through a Blob object URL with media type `application/json` or `text/markdown`, and SHALL revoke the object URL after the download starts.

### Requirement 18: Engine Boundary, Determinism, and Purity

**User Story:** As a maintainer, I want the UI to stay a thin, deterministic client of the verified engine, so that the instrument shows what the engine proves and nothing else.

#### Acceptance Criteria

1. THE Instrument_UI SHALL leave every file under `src/plc/`, `src/verifier/`, and `src/presets/` and the `plc-verifier` spec unchanged.
2. THE Instrument_UI SHALL import engine functionality only from the Engine_API index modules `src/plc/index.ts`, `src/verifier/index.ts`, and `src/presets/index.ts`, and the Fuzz_Worker SHALL import it only from `src/verifier/index.ts`.
3. THE Session_Controller, Timeline_Controller, Ladder_Layout, Waveform_Layout, Plain_English_Describer, Receipt_Formatter, `decideAudioCue`, `computeProofDelta`, and the Plant_Mapping SHALL import no DOM type or DOM global, so that they run in the Vitest Node environment.
4. THE Instrument_UI SHALL use a fixed fuzz seed constant and SHALL call `Math.random` and `Date.now` in no module, with elapsed-time telemetry read from the injectable Clock and animation time taken from the `requestAnimationFrame` timestamp.
5. THE Instrument_UI SHALL contain zero calls to `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, or `sendBeacon`, and zero runtime LLM calls.
6. THE Instrument_UI SHALL contain zero `any` type annotations, zero `as any` assertions, and zero `@ts-ignore` or `@ts-nocheck` directives in the files under `src/ui/`, `src/crt/`, `src/workers/`, and `src/main.ts`.
7. FOR ALL identical Presets, Variants, and user command sequences, THE Instrument_UI SHALL produce identical Exported_Receipts except for the `elapsedMs` field.
8. THE Instrument_UI SHALL pass the existing `tests/purity.test.ts` guard without modification of that file.

### Requirement 19: Test Coverage and Regression Gates

**User Story:** As a maintainer, I want the new UI logic covered by fast deterministic tests and the existing suite kept green, so that the instrument cannot regress the verified engine.

#### Acceptance Criteria

1. THE Test_Suite SHALL include unit tests for the Session_Controller covering preset selection, Variant toggling, Verify with each Verdict, fuzz result handling, Timeline source transitions, and error results.
2. THE Test_Suite SHALL include fast-check property tests for the Timeline_Controller covering the bounds invariant of Requirement 10.2, the step round-trip of Requirement 10.17, and tick determinism for arbitrary delta sequences.
3. THE Test_Suite SHALL include unit and fast-check property tests for the Receipt_Formatter covering the round-trip of Requirement 17.10, determinism, JSON key order, Markdown structure, file naming, and every error case of `parseReceiptJson`.
4. THE Test_Suite SHALL include fast-check property tests for the Ladder_Layout covering completeness, non-overlap, and contact order against the `contacts` arrays of real `RungTraceEntry` values, over the three Preset Programs and generated valid Programs.
5. THE Test_Suite SHALL include fast-check property tests for the Waveform_Layout covering the polyline bounds property of Requirement 9.13 and Channel values against the PLC_State of each Cycle.
6. THE Test_Suite SHALL include tests of the Plain_English_Describer for all six opcodes and all three Timer status bits.
7. THE Test_Suite SHALL include a property test that the danger-iff-violation property of Requirement 5.8 holds over the three Presets for both Variants and every Cycle of their timelines.
8. THE Test_Suite SHALL include, for each Preset, an end-to-end Session_Controller test that runs Verify on the `FAULTY` Variant, applies the fix, and asserts a faulty Verdict of `VIOLATION`, a fixed Verdict other than `VIOLATION`, and a replay that holds in all cycles.
9. THE Test_Suite SHALL include Fuzz_Client tests using a fake worker that cover request posting, stale-response discarding, cancellation, `failure` responses, and the unsupported-worker case.
10. THE Test_Suite SHALL include a static guard test that scans `src/main.ts`, `src/ui/`, `src/crt/`, and `src/workers/` and asserts Requirements 14.2, 14.11, 18.2, 18.3, 18.4, 18.5, and 18.6.
11. WHEN `vitest run` executes, THE Test_Suite SHALL pass all 173 existing tests and all new tests.
12. WHEN `tsc --noEmit` executes, THE project SHALL report zero errors.
13. WHEN `vite build` executes, THE project SHALL complete without error and emit the Fuzz_Worker as a separate chunk.
14. THE new tests SHALL run in the `unit` project group of `vitest.config.ts` and SHALL add less than 5 seconds to the total unit run time.
