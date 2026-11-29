# Requirements Document

## Introduction

This spec covers the verification core of RungScope: a pure TypeScript PLC engine, a bounded breadth-first model checker, a deterministic causal blame analyzer, a `fast-check` adversarial fuzzer/shrinker, three industrial faulty-vs-fixed preset circuits, and the Vitest + `fast-check` test suites that prove their behavior.

Code lives under `src/plc/` (ladder AST, validation, scan-cycle evaluator, canonical serialization, SHA-256 digest), `src/verifier/` (invariant evaluator, BFS model checker, causal blame analyzer, fuzzer), `src/presets/` (preset circuits and metadata), and `tests/` (unit and property-based suites). `src/plc/` and `src/verifier/` are pure TypeScript with zero DOM imports. Everything runs client-side with no backend and no network calls.

Out of scope: the HTML5 Canvas CRT oscilloscope (`src/crt/`), the ladder rung highlighter UI, any textual ladder-logic parser (programs are constructed as typed AST values), and any UI wiring in `src/main.ts`.

Assumed scan semantics (classic Allen-Bradley style, simplified):
- One Scan_Cycle equals one discrete timer tick.
- At the start of a Scan_Cycle the Input_Image is replaced by the supplied Input_Vector and then held constant for the rest of that Scan_Cycle.
- Rungs are evaluated top to bottom in program order. A bit written by an earlier rung is visible to later rungs within the same Scan_Cycle.
- During model checking, the environment may choose any Input_Vector on every Scan_Cycle.

## Glossary

- **PLC_Engine**: The module in `src/plc/` that defines the ladder AST, validates Programs, and executes Scan_Cycles.
- **Program**: An ordered list of Rungs plus declarations of input tags, internal/output bit tags, and Timer tags.
- **Rung**: One ladder line consisting of a Contact_Network (left side) and one or more Output_Instructions (right side), identified by a unique rung id and its zero-based rung index in the Program.
- **Contact_Network**: A boolean structure of Contacts composed in series (logical AND) and in parallel Branches (logical OR).
- **Branch**: A parallel element inside a Contact_Network; a Branch is energized when at least one of its series paths is energized.
- **Contact**: An `XIC` (examine if closed: TRUE when the referenced bit is 1) or `XIO` (examine if open: TRUE when the referenced bit is 0) instruction referencing an input tag, bit tag, or Timer status bit (`EN`, `TT`, `DN`).
- **Output_Instruction**: One of `OTE`, `OTL`, `OTU`, or `TON`.
- **OTE**: Output energize. Writes the Rung_Condition to the referenced bit.
- **OTL**: Output latch. Sets the referenced bit to 1 when the Rung_Condition is TRUE and leaves the bit unchanged otherwise.
- **OTU**: Output unlatch. Sets the referenced bit to 0 when the Rung_Condition is TRUE and leaves the bit unchanged otherwise.
- **TON**: Timer-on-delay instruction operating on a Timer.
- **Timer**: A record with fields `EN` (enabled), `TT` (timing), `DN` (done), `acc` (accumulated ticks, integer), and `preset` (target ticks, positive integer).
- **Rung_Condition**: The boolean result of evaluating a Rung's Contact_Network against the current PLC_State.
- **PLC_State**: An immutable value holding the Input_Image, all bit tag values, all Timer records, and the scan counter.
- **Input_Image**: The input tag values held constant during one Scan_Cycle.
- **Input_Vector**: An assignment of a boolean value to every declared input tag, supplied for one Scan_Cycle.
- **Scan_Cycle**: One execution of all Rungs in program order, performed by the `stepScanCycle` function.
- **Scan_Result**: The return value of `stepScanCycle`, containing `nextState`, a Rung_Trace_Snapshot, and the Circuit_Digest.
- **Rung_Trace_Snapshot**: A per-Scan_Cycle record listing, for every Rung in order, the energization value of each Contact, the Rung_Condition, and the before/after values of every tag written by the Rung's Output_Instructions.
- **Canonical_Serializer**: The PLC_Engine component that converts a Program into a canonical UTF-8 string whose content depends only on the Program's semantic content.
- **Circuit_Digest**: The lowercase 64-character hexadecimal SHA-256 hash of the Canonical_Serializer output for a Program.
- **SHA256_Function**: The synchronous pure TypeScript SHA-256 implementation conforming to FIPS 180-4.
- **Program_Validator**: The PLC_Engine component that checks a Program for structural errors before execution.
- **Invariant**: A boolean safety expression over tag values built from tag references (input tags, bit tags, Timer status bits), `AND`, `OR`, `NOT`, `IMPLIES`, and `MUTEX` (TRUE when at most one listed operand is TRUE).
- **Invariant_Evaluator**: The verifier component that evaluates an Invariant against a PLC_State.
- **Model_Checker**: The `verifyProgramBFS` function in `src/verifier/` that explores Reachable_States breadth-first.
- **Reachable_State**: A PLC_State obtainable from the initial PLC_State through a finite sequence of Scan_Cycles.
- **State_Key**: A canonical string encoding of a PLC_State excluding the scan counter, used to detect previously visited states.
- **Depth**: The number of Scan_Cycles between the initial PLC_State (depth 0) and a given PLC_State along the BFS tree.
- **Counterexample_Trace**: An ordered list of steps, each holding the Input_Vector applied, the resulting PLC_State, and the Rung_Trace_Snapshot, that leads from the initial PLC_State to a PLC_State violating the Invariant.
- **Blame_Analyzer**: The verifier component that derives a plain-English causal explanation of an Invariant violation from Rung_Trace_Snapshots.
- **Blame_Report**: The output of the Blame_Analyzer: an ordered list of Blame_Entries plus a combined plain-English summary string.
- **Blame_Entry**: One causal statement naming the scan index, rung index, rung id, Output_Instruction, written tag, and the Contact values that energized or de-energized the Rung.
- **Verification_Receipt**: The record emitted by the Model_Checker containing the Verdict, Circuit_Digest, explored state count, depth reached, elapsed time, configured bounds, and bound-hit reason.
- **Verdict**: One of `SAFE`, `VIOLATION`, or `BOUNDED_SAFE`.
- **Fuzzer**: The `fuzzProgram` function in `src/verifier/` that uses `fast-check` to generate and shrink Input_Vector sequences.
- **Fuzz_Result**: The return value of the Fuzzer, containing the outcome, seed, number of runs, initial counterexample length, shrunk counterexample length, and the shrunk Counterexample_Trace.
- **Preset**: A named pair of a faulty Program and a fixed Program plus one Invariant and Preset_Metadata, stored in `src/presets/`.
- **Preset_Metadata**: Descriptive fields of a Preset: id, title, hazard description, physical consequence of the violation, and description of the fix.
- **Preset_Registry**: The exported list of all Presets.
- **Test_Suite**: The Vitest and `fast-check` test files under `tests/`.

## Requirements

### Requirement 1: Ladder Logic AST and Program Validation

**User Story:** As a controls engineer, I want to describe relay-rung ladder logic as typed data and have structural errors reported before execution, so that I can trust that the verifier analyzes a well-formed circuit.

#### Acceptance Criteria

1. THE PLC_Engine SHALL define strict TypeScript types, without `any`, for Program, Rung, Contact_Network, Branch, Contact (`XIC`, `XIO`), and Output_Instruction (`OTE`, `OTL`, `OTU`, `TON`).
2. THE PLC_Engine SHALL allow a Contact to reference an input tag, a bit tag, or the `EN`, `TT`, or `DN` status bit of a declared Timer.
3. WHEN a Program is submitted to the Program_Validator, THE Program_Validator SHALL return a result that is either valid or contains a list of structured errors, each with an error code, a rung id when applicable, and a message.
4. IF a Contact or Output_Instruction references an undeclared tag, THEN THE Program_Validator SHALL report an `UNKNOWN_TAG` error naming the tag and rung id.
5. IF an `OTE`, `OTL`, or `OTU` instruction targets an input tag or a Timer status bit, THEN THE Program_Validator SHALL report a `WRITE_TO_READONLY` error naming the tag and rung id.
6. IF two Rungs share the same rung id, THEN THE Program_Validator SHALL report a `DUPLICATE_RUNG_ID` error naming the rung id.
7. IF a tag name is declared more than once across input tags, bit tags, and Timer tags, THEN THE Program_Validator SHALL report a `DUPLICATE_TAG` error naming the tag.
8. IF a Timer preset is not a positive integer, THEN THE Program_Validator SHALL report an `INVALID_TIMER_PRESET` error naming the Timer.
9. IF a Rung contains zero Output_Instructions, THEN THE Program_Validator SHALL report an `EMPTY_OUTPUT` error naming the rung id.
10. IF a Program declares more than 8 input tags, THEN THE Program_Validator SHALL report a `TOO_MANY_INPUTS` error stating the declared count and the limit of 8.
11. THE Program_Validator SHALL accept a Program in which multiple Rungs write the same bit tag, so that dual-coil faults remain expressible.

### Requirement 2: Deterministic Immutable Scan Cycle

**User Story:** As a controls engineer, I want a pure scan-cycle function that mirrors classic PLC execution order, so that every simulated scan is reproducible and free of hidden side effects.

#### Acceptance Criteria

1. THE PLC_Engine SHALL provide a function that creates the initial PLC_State for a Program, with all input tags, bit tags, and Timer `EN`, `TT`, `DN` bits set to 0, all Timer `acc` values set to 0, and the scan counter set to 0.
2. WHEN `stepScanCycle` is called with a valid Program, a PLC_State, and an Input_Vector, THE PLC_Engine SHALL return a Scan_Result containing `nextState`, a Rung_Trace_Snapshot, and the Circuit_Digest.
3. WHEN `stepScanCycle` begins a Scan_Cycle, THE PLC_Engine SHALL replace the Input_Image with the supplied Input_Vector before evaluating any Rung.
4. WHILE a Scan_Cycle is executing, THE PLC_Engine SHALL evaluate Rungs in ascending rung index order, with each Rung reading bit and Timer values as written by all earlier Rungs in the same Scan_Cycle.
5. THE PLC_Engine SHALL evaluate a series path as TRUE when all Contacts and Branches in the path are TRUE, and a Branch as TRUE when at least one of its series paths is TRUE.
6. THE PLC_Engine SHALL evaluate a Rung with an empty Contact_Network as having a Rung_Condition of TRUE.
7. WHEN a Rung contains multiple Output_Instructions, THE PLC_Engine SHALL execute the Output_Instructions in their listed order using the single Rung_Condition computed for that Rung before any of its Output_Instructions execute.
8. WHEN `stepScanCycle` completes, THE PLC_Engine SHALL leave the supplied Program, PLC_State, and Input_Vector deep-equal to their values before the call.
9. WHEN `stepScanCycle` completes, THE PLC_Engine SHALL return a `nextState` whose scan counter equals the input PLC_State scan counter plus 1.
10. FOR ALL valid Programs, PLC_States, and Input_Vectors, calling `stepScanCycle` twice with identical arguments SHALL produce deep-equal Scan_Results (determinism property).
11. IF `stepScanCycle` is called with an Input_Vector that omits a declared input tag or contains an undeclared input tag, THEN THE PLC_Engine SHALL throw an error naming the offending tag.
12. IF `stepScanCycle` is called with a Program that fails validation, THEN THE PLC_Engine SHALL throw an error containing the Program_Validator error codes.

### Requirement 3: Output Instruction Semantics (OTE, OTL, OTU)

**User Story:** As a controls engineer, I want energize, latch, and unlatch coils to behave like real relay outputs, so that latch-related faults in my circuit are reproduced faithfully.

#### Acceptance Criteria

1. WHEN an `OTE` instruction executes, THE PLC_Engine SHALL set the referenced bit to 1 if the Rung_Condition is TRUE and to 0 if the Rung_Condition is FALSE.
2. WHEN an `OTL` instruction executes with a TRUE Rung_Condition, THE PLC_Engine SHALL set the referenced bit to 1.
3. WHEN an `OTL` instruction executes with a FALSE Rung_Condition, THE PLC_Engine SHALL leave the referenced bit unchanged.
4. WHEN an `OTU` instruction executes with a TRUE Rung_Condition, THE PLC_Engine SHALL set the referenced bit to 0.
5. WHEN an `OTU` instruction executes with a FALSE Rung_Condition, THE PLC_Engine SHALL leave the referenced bit unchanged.
6. WHEN multiple Output_Instructions write the same bit within one Scan_Cycle, THE PLC_Engine SHALL retain the value written by the last executed Output_Instruction in program order.
7. FOR ALL Programs and Input_Vector sequences, a bit written only by `OTL` and `OTU` instructions SHALL change value between consecutive Scan_Cycles only when an `OTL` or `OTU` instruction targeting that bit had a TRUE Rung_Condition during that Scan_Cycle (latch retention property).

### Requirement 4: Discrete-Tick TON Timers

**User Story:** As a controls engineer, I want timer-on-delay instructions that count discrete scan ticks, so that timer-dependent race conditions are reproducible and finite for model checking.

#### Acceptance Criteria

1. WHEN a `TON` instruction executes with a TRUE Rung_Condition, THE PLC_Engine SHALL set `EN` to 1 and set `acc` to the minimum of (`acc` + 1) and `preset`.
2. WHEN a `TON` instruction executes with a TRUE Rung_Condition, THE PLC_Engine SHALL set `DN` to 1 if the updated `acc` equals `preset` and to 0 otherwise.
3. WHEN a `TON` instruction executes, THE PLC_Engine SHALL set `TT` to 1 if the updated `EN` is 1 and the updated `DN` is 0, and to 0 otherwise.
4. WHEN a `TON` instruction executes with a FALSE Rung_Condition, THE PLC_Engine SHALL set `EN`, `TT`, and `DN` to 0 and `acc` to 0.
5. FOR ALL Programs and Input_Vector sequences, every Timer SHALL satisfy `0 <= acc <= preset` after every Scan_Cycle (timer bounds invariant).
6. FOR ALL Programs and Input_Vector sequences, every Timer SHALL satisfy `DN = 1` exactly when `EN = 1` and `acc = preset`, and `TT = 1` exactly when `EN = 1` and `DN = 0`, after every Scan_Cycle (timer status invariant).
7. FOR ALL Programs with a Timer of preset P, holding that Timer's Rung_Condition TRUE for P consecutive Scan_Cycles starting from `acc = 0` SHALL result in `DN = 1` after the P-th Scan_Cycle and `DN = 0` after each earlier Scan_Cycle (timer delay property).

### Requirement 5: Rung Trace Snapshot Telemetry

**User Story:** As a controls engineer, I want per-rung and per-contact energization telemetry for every scan, so that I can see which contacts drove each coil.

#### Acceptance Criteria

1. WHEN a Scan_Cycle completes, THE PLC_Engine SHALL produce a Rung_Trace_Snapshot containing one entry per Rung in ascending rung index order.
2. THE PLC_Engine SHALL record in each Rung_Trace_Snapshot entry the rung index, rung id, Rung_Condition, and, for every Contact, the Contact's instruction, referenced tag, referenced bit value, and Contact energization value.
3. THE PLC_Engine SHALL record in each Rung_Trace_Snapshot entry, for every Output_Instruction, the instruction type, target tag, value before execution, and value after execution, including Timer `EN`, `TT`, `DN`, and `acc` for `TON`.
4. THE PLC_Engine SHALL record in each Rung_Trace_Snapshot the scan counter value of the resulting `nextState`.
5. FOR ALL Scan_Results, re-evaluating each recorded Contact from its recorded referenced bit value SHALL reproduce the recorded Contact energization value, and re-evaluating the Contact_Network from the recorded Contact values SHALL reproduce the recorded Rung_Condition (snapshot consistency property).

### Requirement 6: Canonical Serialization and SHA-256 Circuit Digest

**User Story:** As a reviewer of a verification result, I want a stable cryptographic fingerprint of the exact circuit that was verified, so that I can confirm a receipt refers to a specific program.

#### Acceptance Criteria

1. THE SHA256_Function SHALL compute digests synchronously in pure TypeScript without Web Crypto, Node built-in modules, or DOM APIs.
2. THE SHA256_Function SHALL produce the FIPS 180-4 reference digests for the inputs `""` (empty), `"abc"`, and `"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"`.
3. THE Canonical_Serializer SHALL produce identical output for two Programs that differ only in object key insertion order or in the declaration order of tags within the same tag category.
4. THE Canonical_Serializer SHALL preserve rung order, contact order, branch structure, and Output_Instruction order in its output.
5. THE PLC_Engine SHALL compute the Circuit_Digest as the SHA256_Function applied to the UTF-8 encoding of the Canonical_Serializer output.
6. FOR ALL valid Programs, computing the Circuit_Digest twice SHALL produce identical 64-character lowercase hexadecimal strings (digest determinism property).
7. FOR ALL valid Programs, changing any rung's instruction type, referenced tag, rung order, or any Timer preset SHALL produce a different Circuit_Digest (digest sensitivity property, checked over generated single-field mutations).
8. THE PLC_Engine SHALL provide a deserializer that reconstructs a Program from Canonical_Serializer output.
9. FOR ALL valid Programs, serializing, then deserializing, then serializing SHALL produce output identical to the first serialization (round-trip property).

### Requirement 7: Safety Invariant Evaluation

**User Story:** As a safety engineer, I want to express boolean safety rules over coil, input, and timer bits, so that the verifier can check hazards such as two motor directions energized at once.

#### Acceptance Criteria

1. THE Invariant_Evaluator SHALL support Invariant nodes for tag reference, `AND` (n-ary), `OR` (n-ary), `NOT` (unary), `IMPLIES` (binary), and `MUTEX` (n-ary).
2. WHEN an Invariant is evaluated against a PLC_State, THE Invariant_Evaluator SHALL return TRUE or FALSE according to standard boolean semantics, with `IMPLIES(a, b)` equal to `NOT a OR b` and `MUTEX` TRUE when at most one operand is TRUE.
3. IF an Invariant references a tag that the Program does not declare, THEN THE Invariant_Evaluator SHALL report an `UNKNOWN_TAG` error naming the tag before any state exploration begins.
4. THE Invariant_Evaluator SHALL provide a function that renders an Invariant as a human-readable string using tag names and the operator names `AND`, `OR`, `NOT`, `IMPLIES`, and `MUTEX`.
5. FOR ALL Invariants and PLC_States, `MUTEX(a, b)` SHALL evaluate equal to `NOT (a AND b)` (operator equivalence property).

### Requirement 8: Bounded BFS Model Checking

**User Story:** As a safety engineer, I want an exhaustive breadth-first search of reachable PLC states within explicit bounds, so that I get the shortest input sequence that violates my safety rule.

#### Acceptance Criteria

1. WHEN `verifyProgramBFS` is called with a valid Program and an Invariant, THE Model_Checker SHALL explore Reachable_States breadth-first starting from the initial PLC_State.
2. THE Model_Checker SHALL use default bounds of `maxDepth` = 15 and `maxStates` = 10000, and SHALL accept caller-supplied overrides for both bounds.
3. THE Model_Checker SHALL check the Invariant against the initial PLC_State and against every newly discovered PLC_State.
4. WHILE expanding a PLC_State, THE Model_Checker SHALL enumerate every Input_Vector over the declared input tags in a fixed ascending binary order with input tags sorted by name.
5. THE Model_Checker SHALL treat two PLC_States with equal State_Keys as the same state and expand each State_Key at most once.
6. WHEN the Model_Checker discovers a PLC_State that violates the Invariant, THE Model_Checker SHALL stop exploration and return Verdict `VIOLATION` with the Counterexample_Trace from the initial PLC_State to the violating PLC_State.
7. WHEN the Model_Checker returns Verdict `VIOLATION`, THE Model_Checker SHALL return a Counterexample_Trace whose length equals the minimum Depth at which any violating PLC_State is reachable.
8. WHEN the Model_Checker exhausts all Reachable_States without exceeding `maxDepth` or `maxStates` and without finding a violation, THE Model_Checker SHALL return Verdict `SAFE`.
9. WHEN the Model_Checker reaches `maxDepth` or `maxStates` with unexplored states remaining and without finding a violation, THE Model_Checker SHALL stop exploration and return Verdict `BOUNDED_SAFE` with the bound-hit reason set to `MAX_DEPTH` or `MAX_STATES`.
10. THE Model_Checker SHALL count at most `maxStates` distinct State_Keys in the explored state count.
11. WHEN `verifyProgramBFS` is called on a Program and Invariant whose exploration discovers up to 10000 distinct states, THE Model_Checker SHALL complete within 500 milliseconds measured on a Node 20 runtime under Vitest.
12. FOR ALL valid Programs and Invariants, calling `verifyProgramBFS` twice with identical arguments SHALL produce Verification_Receipts and Counterexample_Traces that are deep-equal after excluding the elapsed time field (model checker determinism property).
13. IF `verifyProgramBFS` is called with a Program that fails validation or an Invariant referencing an unknown tag, THEN THE Model_Checker SHALL return a structured error result containing the validation errors and SHALL skip exploration.

### Requirement 9: Counterexample Replay Validity

**User Story:** As a safety engineer, I want every counterexample to be independently replayable, so that I can trust a reported violation is real and not an artifact of the search.

#### Acceptance Criteria

1. THE Model_Checker SHALL provide a `replayTrace` function that applies the Input_Vectors of a Counterexample_Trace in order via `stepScanCycle`, starting from the initial PLC_State.
2. FOR ALL Counterexample_Traces returned by the Model_Checker or the Fuzzer, replaying the Input_Vectors via `replayTrace` SHALL reproduce PLC_States and Rung_Trace_Snapshots deep-equal to those recorded in each trace step (replay fidelity property).
3. FOR ALL Counterexample_Traces returned by the Model_Checker or the Fuzzer, the final replayed PLC_State SHALL violate the Invariant (replay violation property).
4. FOR ALL Counterexample_Traces returned by the Model_Checker, every PLC_State before the final step SHALL satisfy the Invariant (first-violation property).

### Requirement 10: Deterministic Causal Blame Analysis

**User Story:** As a controls engineer, I want a plain-English explanation of which rungs and contacts caused a violation, so that I can locate the faulty rung without reading raw state dumps.

#### Acceptance Criteria

1. WHEN the Model_Checker returns Verdict `VIOLATION`, THE Blame_Analyzer SHALL produce a Blame_Report attached to the result.
2. THE Blame_Analyzer SHALL derive every Blame_Entry solely from the Rung_Trace_Snapshots and PLC_States in the Counterexample_Trace and from the Invariant.
3. THE Blame_Analyzer SHALL identify the tags referenced by the Invariant whose values cause the Invariant to evaluate FALSE in the final PLC_State.
4. FOR EACH tag identified in criterion 3, THE Blame_Analyzer SHALL produce a Blame_Entry for the last Output_Instruction that wrote the tag's final value, or, when the tag is an input tag, a Blame_Entry naming the input value supplied in the final Input_Vector.
5. WHEN a blamed tag was last written in a Scan_Cycle earlier than the final step, THE Blame_Analyzer SHALL produce a Blame_Entry for the Output_Instruction and scan index at which the tag last changed value.
6. THE Blame_Analyzer SHALL render each Blame_Entry as one English sentence stating the scan index, rung index, rung id, instruction and target tag, resulting value, and each Contact with its instruction, tag, and energization value (for example: "Scan 3, rung 2 (fwd_motor): OTE Motor_Fwd set TRUE because XIC Start_Fwd was TRUE and XIO Motor_Rev was TRUE.").
7. THE Blame_Analyzer SHALL order Blame_Entries by ascending scan index, then ascending rung index.
8. THE Blame_Analyzer SHALL produce a summary string that names the violated Invariant rendering and concatenates the Blame_Entry sentences in order.
9. FOR ALL Counterexample_Traces, running the Blame_Analyzer twice on the same trace and Invariant SHALL produce identical Blame_Reports (blame determinism property).
10. FOR ALL Blame_Entries, the rung index, rung id, target tag, and Contact values named in the entry SHALL match the corresponding entry in the Rung_Trace_Snapshot of the named scan (blame grounding property).

### Requirement 11: Verification Receipt

**User Story:** As a reviewer, I want a compact, reproducible receipt for every verification run, so that I can cite exactly what was checked and how far the search went.

#### Acceptance Criteria

1. WHEN `verifyProgramBFS` completes exploration, THE Model_Checker SHALL return a Verification_Receipt containing the Verdict, Circuit_Digest, rendered Invariant string, explored state count, depth reached, elapsed time in milliseconds, `maxDepth`, `maxStates`, bound-hit reason (`NONE`, `MAX_DEPTH`, or `MAX_STATES`), and Counterexample_Trace length (0 when no violation exists).
2. THE Model_Checker SHALL set the Verification_Receipt depth reached to the greatest Depth of any PLC_State discovered during exploration.
3. THE Model_Checker SHALL set the Verification_Receipt Circuit_Digest equal to the Circuit_Digest returned by `stepScanCycle` for the same Program.
4. THE Model_Checker SHALL measure elapsed time using a monotonic clock available in both browsers and Node without DOM imports.
5. WHEN the Verdict is `SAFE` or `VIOLATION`, THE Model_Checker SHALL set the bound-hit reason to `NONE`.

### Requirement 12: fast-check Adversarial Fuzzer and Shrinker

**User Story:** As a safety engineer, I want a seeded property-based fuzzer that hunts for violating input sequences and shrinks them, so that I get a second, independent check and a minimal reproduction.

#### Acceptance Criteria

1. WHEN `fuzzProgram` is called with a valid Program, an Invariant, a seed, a run count, and a maximum sequence length, THE Fuzzer SHALL use `fast-check` with the supplied seed to generate Input_Vector sequences of length 1 to the maximum sequence length.
2. THE Fuzzer SHALL use default values of 200 runs and a maximum sequence length of 15 when the caller omits them.
3. WHEN a generated sequence drives the Program to a PLC_State that violates the Invariant, THE Fuzzer SHALL record the initial counterexample length as the number of Scan_Cycles up to and including the first violating Scan_Cycle.
4. WHEN `fast-check` finishes shrinking a failing sequence, THE Fuzzer SHALL return a Fuzz_Result with outcome `VIOLATION`, the initial counterexample length, the shrunk counterexample length, and the shrunk Counterexample_Trace truncated at the first violating Scan_Cycle.
5. WHEN all runs complete without a violation, THE Fuzzer SHALL return a Fuzz_Result with outcome `NO_VIOLATION_FOUND`, the seed, and the number of runs executed.
6. FOR ALL Fuzz_Results with outcome `VIOLATION`, the shrunk counterexample length SHALL be less than or equal to the initial counterexample length (shrink monotonicity property).
7. FOR ALL Fuzz_Results with outcome `VIOLATION` on a Program that also yields a BFS `VIOLATION`, the shrunk counterexample length SHALL be greater than or equal to the BFS Counterexample_Trace length (BFS minimality cross-check property).
8. FOR ALL Programs, Invariants, and seeds, calling `fuzzProgram` twice with identical arguments SHALL produce deep-equal Fuzz_Results (fuzzer determinism property).
9. IF `fuzzProgram` is called with a Program that fails validation or an Invariant referencing an unknown tag, THEN THE Fuzzer SHALL return a structured error result containing the validation errors and SHALL skip fuzzing.

### Requirement 13: Industrial Faulty-vs-Fixed Presets

**User Story:** As a RungScope user, I want three ready-made industrial circuits, each with a faulty and a fixed version and a clear physical consequence, so that I can see the verifier catch real hazards immediately.

#### Acceptance Criteria

1. THE Preset_Registry SHALL contain exactly three Presets with ids `dual-coil-conveyor-hazard`, `thermal-interlock-race`, and `estop-timer-trap`, in that order.
2. THE Preset_Registry SHALL provide for each Preset a faulty Program, a fixed Program, an Invariant, and Preset_Metadata with non-empty id, title, hazard description, physical consequence, and fix description.
3. THE Preset_Registry SHALL define `dual-coil-conveyor-hazard` as a conveyor circuit in which the faulty Program writes a motor coil from more than one Rung so that the conveyor motor is energized in a state that the Invariant forbids.
4. THE Preset_Registry SHALL define `thermal-interlock-race` as a heater circuit in which the faulty Program's rung ordering or latch logic allows the heater output to be energized while the over-temperature input is TRUE in the same Scan_Cycle.
5. THE Preset_Registry SHALL define `estop-timer-trap` as a motor circuit in which the faulty Program's TON timer logic allows the motor output to be energized while the emergency-stop input is TRUE or to restart without a new start command after the emergency stop clears.
6. FOR EACH Preset, the faulty Program and the fixed Program SHALL pass the Program_Validator and declare the same input tags.
7. FOR EACH Preset, `verifyProgramBFS` with default bounds SHALL return Verdict `VIOLATION` for the faulty Program within 500 milliseconds.
8. FOR EACH Preset, `verifyProgramBFS` with default bounds SHALL return Verdict `SAFE` or `BOUNDED_SAFE` for the fixed Program within 500 milliseconds.
9. FOR EACH Preset, the BFS Counterexample_Trace for the faulty Program SHALL have a length between 1 and 15 inclusive.
10. FOR EACH Preset, `fuzzProgram` with default settings and seed 42 SHALL return outcome `VIOLATION` for the faulty Program and outcome `NO_VIOLATION_FOUND` for the fixed Program.
11. FOR EACH Preset, the Blame_Report for the faulty Program SHALL name at least one rung id belonging to a Rung that differs between the faulty Program and the fixed Program.

### Requirement 14: Purity, Determinism, and Platform Constraints

**User Story:** As the RungScope maintainer, I want the engine and verifier to stay pure, typed, and client-side, so that results are reproducible in any browser and testable in Node.

#### Acceptance Criteria

1. THE PLC_Engine and the Model_Checker SHALL contain zero imports of DOM types, `window`, `document`, Canvas APIs, or `src/crt/` modules in any file under `src/plc/` or `src/verifier/`.
2. THE PLC_Engine, Model_Checker, Blame_Analyzer, and Fuzzer SHALL perform zero network requests and zero calls to backend services.
3. THE PLC_Engine, Model_Checker, Blame_Analyzer, and Fuzzer SHALL use only the supplied seed as a source of randomness and SHALL exclude `Math.random` and wall-clock values from all outputs other than the elapsed time field.
4. THE PLC_Engine, Model_Checker, Blame_Analyzer, Fuzzer, and Preset_Registry SHALL compile under the repository `tsconfig.json` with `strict: true` and zero uses of the `any` type.
5. THE PLC_Engine SHALL return PLC_States, Scan_Results, and Rung_Trace_Snapshots typed as `readonly` structures.

### Requirement 15: Test Suite Coverage

**User Story:** As the RungScope maintainer, I want unit and property-based tests that lock in the engine's guarantees, so that regressions in determinism or safety semantics are caught automatically.

#### Acceptance Criteria

1. THE Test_Suite SHALL organize test files under `tests/plc/` and `tests/verifier/` mirroring `src/plc/` and `src/verifier/`, plus `tests/presets/` for Preset checks.
2. THE Test_Suite SHALL implement every acceptance criterion marked as a property in Requirements 2 through 12 as a `fast-check` property test with at least 100 runs and a fixed seed.
3. THE Test_Suite SHALL include a `fast-check` arbitrary that generates valid Programs with 1 to 8 input tags, 1 to 6 bit tags, 0 to 2 Timers with presets from 1 to 5, and 1 to 8 Rungs containing series and parallel Contacts.
4. THE Test_Suite SHALL include example-based unit tests for each Program_Validator error code and for the SHA256_Function reference vectors.
5. THE Test_Suite SHALL include one test per Preset asserting the faulty BFS Verdict, the fixed BFS Verdict, the 500-millisecond time bound, the counterexample length bound, and counterexample replay validity.
6. WHEN `npm test` runs, THE Test_Suite SHALL execute all tests via `vitest run` with zero failures.
