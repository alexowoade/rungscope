# Design Document: plc-verifier

## Overview

This design covers the verification core of RungScope: the ladder-logic engine in `src/plc/`, the verifier in `src/verifier/`, the three faulty/fixed presets in `src/presets/`, and the Vitest + `fast-check` suites in `tests/`. Everything is pure TypeScript, runs client-side, and is deterministic: the same Program, Invariant, bounds, and seed always produce the same states, traces, blame text, and SHA-256 digest. The only value that may vary between runs is `elapsedMs`.

Key design decisions:

1. **Two evaluators with one meaning.** `stepScanCycle` is the reference evaluator. It works on readonly records and produces full Rung_Trace_Snapshots. The BFS model checker and the fuzzer run on a compiled kernel instead: integer-slot state, precomputed slot indices, and no telemetry. Requirement 8.11 forces this split. With 8 inputs, 10,000 states means up to 2,560,000 scan cycles, which an allocating, snapshot-producing evaluator cannot finish in 500 ms. A model-based property test keeps the two evaluators equivalent (Property 9). Counterexamples are always rebuilt with `stepScanCycle` through `replayTrace`, so every trace the user sees comes from the reference evaluator.
2. **Per-Program memoization.** Validation result, canonical string, Circuit_Digest, and the compiled kernel are cached in a `WeakMap` keyed by the Program object. `stepScanCycle` returns the digest on every call (Requirement 2.2), and without the cache it would re-hash the program on every scan. Programs are treated as immutable values; the cache never mutates them, so Requirement 2.8 still holds.
3. **Numeric State_Keys.** A state is encoded as a mixed-radix integer when the product of slot radices fits under `2^53` (booleans are radix 2, a Timer `acc` is radix `preset + 1`). This covers every generated test program and every preset. Larger programs fall back to a string key. Both encodings are injective over the states of one Program and both exclude the scan counter (Requirement 8.5).
4. **The fuzzer records its own first failure.** fast-check 4.11 fills `RunDetails.failures` only when verbose mode is on (confirmed in `node_modules/fast-check/lib/fast-check.d.ts`, `RunDetails.failures` doc comment). The fuzzer therefore captures the first failing sequence inside the predicate closure, before shrinking starts, and reads the shrunk value from `RunDetails.counterexample`. The run never uses `interruptAfterTimeLimit`, because a wall-clock cutoff would break determinism.
5. **No wall-clock budget inside BFS.** Exploration stops only on `maxDepth` and `maxStates`. Those two bounds cap the work at `maxStates × 2^inputs` kernel steps, so the browser cannot hang and the verdict never depends on machine speed. Elapsed time is measured and reported but never steers the search.
6. **No textual parser.** Programs are typed AST values. The canonical serializer and deserializer are the only text formats (out of scope: any ladder-text parser, per requirements.md).

Research notes that shaped the design:
- fast-check `check(property, { seed, numRuns })` returns `RunDetails` with `failed`, `numRuns` (runs up to and including the first failure), `numShrinks`, and `counterexample` (the minimal failing value after shrinking). `failures` is empty unless `verbose >= Verbosity.Verbose`. Source: installed `fast-check@4.11.0` type declarations.
- SHA-256 reference digests for `""`, `"abc"`, and `"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"` come from [NIST FIPS 180-4](https://csrc.nist.gov/pubs/fips/180-4/upd1/final) and the [NIST example values](https://csrc.nist.gov/projects/cryptographic-standards-and-guidelines/example-values).
- `TextEncoder` types live in `lib.dom.d.ts`, so UTF-8 encoding is hand-written (~30 lines) to keep `src/plc/` free of DOM types. `performance.now()` is on `globalThis` in browsers and in Node 16+; it is read through an injectable clock in `src/verifier/clock.ts`.
- Scan semantics follow the classic Allen-Bradley model already stated in requirements.md: input image latched at scan start, rungs evaluated top to bottom, writes visible to later rungs in the same scan.

## Architecture

```mermaid
graph TD
  subgraph plc["src/plc (pure, no DOM)"]
    T["types.ts: AST, state, trace types"]
    V["validate.ts: Program_Validator"]
    S["state.ts: createInitialState, input vectors"]
    SC["scan.ts: stepScanCycle reference evaluator"]
    K["kernel.ts: compiled fast kernel"]
    C["canonical.ts: serialize / deserialize"]
    H["sha256.ts + utf8.ts"]
    D["digest.ts: circuitDigest + WeakMap cache"]
  end
  subgraph verifier["src/verifier (pure, no DOM)"]
    I["invariant.ts: evaluate, render, validate, explain"]
    B["bfs.ts: verifyProgramBFS"]
    R["replay.ts: replayTrace"]
    BL["blame.ts: Blame_Analyzer"]
    F["fuzz.ts: fuzzProgram"]
    CL["clock.ts"]
  end
  subgraph presets["src/presets"]
    PR["registry.ts: three Presets"]
  end
  subgraph tests["tests"]
    TP["plc/*, verifier/*, presets/*, arbitraries.ts"]
  end

  V --> SC
  S --> SC
  SC --> K
  C --> D
  H --> D
  D --> SC
  I --> B
  SC --> B
  K --> B
  B --> R
  SC --> R
  B --> BL
  I --> F
  K --> F
  F --> R
  CL --> B
  CL --> F
  B --> PR
  F --> PR
```

### Layering and purity

`src/plc/` and `src/verifier/` import only from each other and from `fast-check` (verifier only). Neither imports `src/crt/`, `src/main.ts`, DOM lib types, `window`, `document`, or Node built-ins. Requirement 14.1 is enforced by an ESLint-style grep test (`tests/purity.test.ts`) that scans the two directories for forbidden identifiers. `strict: true` with no `any` is enforced by `tsc --noEmit` in `npm run build` and the existing `tsconfig.json`.

### Determinism strategy

- No `Math.random`, `Date.now`, or `new Date()` in engine, verifier, blame, or presets. The fuzzer's only randomness source is the fast-check seed.
- `performance.now()` is accessed only through `clock.ts` and its result flows only into `elapsedMs`, which every determinism property explicitly excludes.
- Object-key order never affects output: the canonical serializer sorts keys and tag declarations, and State_Keys are built from a fixed slot order (tags sorted by name, then Timers sorted by name).

### BFS execution model

`verifyProgramBFS` compiles the Program to a kernel, encodes the initial state, checks the Invariant on it, then runs a FIFO queue of encoded states. For each dequeued state it enumerates all `2^inputs` input vectors in ascending binary order (input tags sorted by name, bit `i` = tag `i`), steps the kernel, and for each resulting state computes its State_Key, checks the Invariant, and enqueues it if unseen and within depth. A parallel `parent` map (childKey → {parentKey, inputVector, depth}) lets the checker reconstruct the path to a violating state; `replayTrace` then rebuilds the full trace with `stepScanCycle`. BFS order guarantees the first violation found sits at minimum depth (Requirement 8.7).

## Components and Interfaces

### src/plc/types.ts

```ts
export type Bit = 0 | 1;
export type ContactKind = 'XIC' | 'XIO';
export type TimerStatusBit = 'EN' | 'TT' | 'DN';

export interface Contact { readonly kind: ContactKind; readonly ref: TagRef; }
// TagRef names an input tag, a bit tag, or a timer status bit.
export type TagRef =
  | { readonly sort: 'tag'; readonly name: string }
  | { readonly sort: 'timer'; readonly name: string; readonly status: TimerStatusBit };

export interface SeriesPath { readonly elements: readonly ContactElement[]; }
export type ContactElement =
  | { readonly type: 'contact'; readonly contact: Contact }
  | { readonly type: 'branch'; readonly branch: Branch };
export interface Branch { readonly paths: readonly SeriesPath[]; }
export interface ContactNetwork { readonly path: SeriesPath; } // empty elements => TRUE

export type OutputInstruction =
  | { readonly op: 'OTE' | 'OTL' | 'OTU'; readonly target: string }  // bit tag
  | { readonly op: 'TON'; readonly timer: string };

export interface Rung {
  readonly id: string;
  readonly network: ContactNetwork;
  readonly outputs: readonly OutputInstruction[];
}

export interface TimerDecl { readonly name: string; readonly preset: number; }
export interface Program {
  readonly inputs: readonly string[];
  readonly bits: readonly string[];
  readonly timers: readonly TimerDecl[];
  readonly rungs: readonly Rung[];
}

export interface TimerState {
  readonly EN: Bit; readonly TT: Bit; readonly DN: Bit;
  readonly acc: number; readonly preset: number;
}
export interface PlcState {
  readonly inputImage: Readonly<Record<string, Bit>>;
  readonly bits: Readonly<Record<string, Bit>>;
  readonly timers: Readonly<Record<string, TimerState>>;
  readonly scan: number;
}
export type InputVector = Readonly<Record<string, Bit>>;
```

Trace types:

```ts
export interface ContactTrace {
  readonly kind: ContactKind; readonly ref: TagRef;
  readonly bitValue: Bit; readonly energized: boolean;
}
export interface OutputTrace {
  readonly op: 'OTE' | 'OTL' | 'OTU' | 'TON';
  readonly target: string;              // bit tag or timer name
  readonly before: OutputSnapshot; readonly after: OutputSnapshot;
}
// OutputSnapshot is { bit: Bit } for coils, or { EN,TT,DN,acc } for TON.
export interface RungTraceEntry {
  readonly index: number; readonly id: string;
  readonly condition: boolean;
  readonly contacts: readonly ContactTrace[];
  readonly outputs: readonly OutputTrace[];
}
export interface RungTraceSnapshot {
  readonly scan: number;                 // scan counter of nextState
  readonly rungs: readonly RungTraceEntry[];
}
export interface ScanResult {
  readonly nextState: PlcState;
  readonly snapshot: RungTraceSnapshot;
  readonly digest: string;
}
```

### src/plc/validate.ts

```ts
export type ValidationErrorCode =
  | 'UNKNOWN_TAG' | 'WRITE_TO_READONLY' | 'DUPLICATE_RUNG_ID'
  | 'DUPLICATE_TAG' | 'INVALID_TIMER_PRESET' | 'EMPTY_OUTPUT'
  | 'TOO_MANY_INPUTS';
export interface ValidationError {
  readonly code: ValidationErrorCode; readonly message: string;
  readonly rungId?: string; readonly tag?: string;
}
export type ValidationResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly errors: readonly ValidationError[] };

export function validateProgram(program: Program): ValidationResult;
```

Covers Requirement 1.3–1.11. Dual-coil writes are accepted (1.11). `WRITE_TO_READONLY` fires when an `OTE`/`OTL`/`OTU` targets an input tag or any name that is a declared Timer (a coil cannot write a timer status bit). The input-count limit is 8 (1.10).

### src/plc/state.ts

```ts
export function createInitialState(program: Program): PlcState;      // Req 2.1
export function assertInputVector(program: Program, v: InputVector): void; // Req 2.11
export function enumerateInputVectors(program: Program): readonly InputVector[]; // ascending binary, Req 8.4
```

### src/plc/scan.ts

```ts
export function stepScanCycle(
  program: Program, state: PlcState, input: InputVector,
): ScanResult;   // Req 2, 3, 4, 5
```

Validates the Program (throws with error codes if invalid, Req 2.12), checks the input vector (Req 2.11), latches the input image, evaluates rungs top to bottom on a working copy where earlier writes are visible to later rungs (Req 2.4), computes each Rung_Condition once before running that rung's outputs (Req 2.7), applies OTE/OTL/OTU/TON semantics (Req 3, 4), and records the snapshot (Req 5). Inputs are never mutated (Req 2.8); `nextState.scan === state.scan + 1` (Req 2.9).

### src/plc/kernel.ts

```ts
export interface CompiledKernel {
  readonly slotCount: number;
  readonly radices: readonly number[];      // 2 for bits, preset+1 for timer acc
  step(slots: Int32Array, inputBits: number): Int32Array; // pure: returns new array
  encode(slots: Int32Array): number | string;             // State_Key
  initialSlots(): Int32Array;
}
export function compileKernel(program: Program): CompiledKernel;
```

The kernel mirrors `stepScanCycle` semantics exactly but omits telemetry and uses typed slots. It is the hot path for BFS and fuzzing. Equivalence with `stepScanCycle` is a correctness property (Property 9), not an assumption.

### src/plc/canonical.ts and digest.ts

```ts
export function serializeProgram(program: Program): string;     // canonical, Req 6.3, 6.4
export function deserializeProgram(text: string): Program;      // Req 6.8
export function circuitDigest(program: Program): string;        // Req 6.5, 6.6 (cached)
```

The canonical form is a JSON-like string with sorted object keys and tag categories sorted by name, while rung order, contact order, branch structure, and output order are preserved (Req 6.3, 6.4). `circuitDigest` = `sha256(utf8(serializeProgram(program)))`, memoized per Program in a `WeakMap`.

### src/plc/sha256.ts and utf8.ts

```ts
export function sha256Hex(bytes: Uint8Array): string;  // FIPS 180-4, Req 6.1, 6.2
export function utf8Encode(text: string): Uint8Array;  // no TextEncoder
```

Synchronous, pure, no Web Crypto / Node / DOM (Req 6.1).

### src/verifier/invariant.ts

```ts
export type Invariant =
  | { readonly node: 'ref'; readonly ref: TagRef }
  | { readonly node: 'and' | 'or' | 'mutex'; readonly operands: readonly Invariant[] }
  | { readonly node: 'not'; readonly operand: Invariant }
  | { readonly node: 'implies'; readonly left: Invariant; readonly right: Invariant };

export function evaluateInvariant(inv: Invariant, state: PlcState): boolean; // Req 7.1, 7.2
export function renderInvariant(inv: Invariant): string;                      // Req 7.4
export function validateInvariant(program: Program, inv: Invariant): ValidationResult; // Req 7.3
export function invariantTagRefs(inv: Invariant): readonly TagRef[];          // used by blame
```

`MUTEX` is TRUE when at most one operand is TRUE (Req 7.2, 7.5). `IMPLIES(a,b) = NOT a OR b`.

### src/verifier/clock.ts

```ts
export interface Clock { now(): number; }
export const defaultClock: Clock; // wraps performance.now() via globalThis
```

### src/verifier/bfs.ts

```ts
export type Verdict = 'SAFE' | 'VIOLATION' | 'BOUNDED_SAFE';
export type BoundHit = 'NONE' | 'MAX_DEPTH' | 'MAX_STATES';
export interface BfsBounds { readonly maxDepth: number; readonly maxStates: number; }

export interface TraceStep {
  readonly input: InputVector; readonly state: PlcState; readonly snapshot: RungTraceSnapshot;
}
export type CounterexampleTrace = readonly TraceStep[];

export interface VerificationReceipt {
  readonly verdict: Verdict; readonly circuitDigest: string;
  readonly invariant: string; readonly exploredStates: number;
  readonly depthReached: number; readonly elapsedMs: number;
  readonly maxDepth: number; readonly maxStates: number;
  readonly boundHit: BoundHit; readonly counterexampleLength: number;
}
export interface BfsSuccess {
  readonly ok: true; readonly receipt: VerificationReceipt;
  readonly trace: CounterexampleTrace;          // empty unless VIOLATION
  readonly blame?: BlameReport;                 // present on VIOLATION
}
export interface BfsErrorResult {
  readonly ok: false; readonly errors: readonly ValidationError[];
}
export type BfsResult = BfsSuccess | BfsErrorResult;

export const DEFAULT_BOUNDS: BfsBounds; // { maxDepth: 15, maxStates: 10000 }

export function verifyProgramBFS(
  program: Program, invariant: Invariant,
  bounds?: Partial<BfsBounds>, clock?: Clock,
): BfsResult;   // Req 8, 11

export function replayTrace(
  program: Program, inputs: readonly InputVector[],
): CounterexampleTrace; // Req 9.1
```

### src/verifier/blame.ts

```ts
export interface BlameEntry {
  readonly scan: number; readonly rungIndex: number; readonly rungId: string;
  readonly op: 'OTE' | 'OTL' | 'OTU' | 'TON' | 'INPUT';
  readonly tag: string; readonly value: Bit;
  readonly contacts: readonly ContactTrace[]; readonly sentence: string;
}
export interface BlameReport { readonly entries: readonly BlameEntry[]; readonly summary: string; }

export function analyzeBlame(
  trace: CounterexampleTrace, invariant: Invariant,
): BlameReport;  // Req 10
```

### src/verifier/fuzz.ts

```ts
export type FuzzOutcome = 'VIOLATION' | 'NO_VIOLATION_FOUND';
export interface FuzzResult {
  readonly ok: true; readonly outcome: FuzzOutcome; readonly seed: number; readonly runs: number;
  readonly initialLength?: number; readonly shrunkLength?: number;
  readonly trace?: CounterexampleTrace;
}
export interface FuzzErrorResult { readonly ok: false; readonly errors: readonly ValidationError[]; }

export interface FuzzConfig {
  readonly seed: number; readonly runs?: number; readonly maxLen?: number;
}
export function fuzzProgram(
  program: Program, invariant: Invariant, config: FuzzConfig, clock?: Clock,
): FuzzResult | FuzzErrorResult;  // defaults runs=200, maxLen=15, Req 12
```

### src/presets/registry.ts

```ts
export interface PresetMetadata {
  readonly id: string; readonly title: string; readonly hazard: string;
  readonly consequence: string; readonly fix: string;
}
export interface Preset {
  readonly meta: PresetMetadata; readonly faulty: Program;
  readonly fixed: Program; readonly invariant: Invariant;
}
export const PRESET_REGISTRY: readonly Preset[]; // exactly 3, fixed order (Req 13.1)
```

## Data Models

### State slot model (kernel)

A Program compiles to an ordered slot vector:
1. Input slots: one per input tag, sorted by name, radix 2. (Input slots hold the latched input image but are overwritten each scan, so they are excluded from the State_Key value computation except insofar as the next input re-sets them — see State_Key below.)
2. Bit slots: one per bit tag, sorted by name, radix 2.
3. Timer slots: for each Timer sorted by name — `EN`, `TT`, `DN` (radix 2 each) and `acc` (radix `preset + 1`).

### State_Key

The State_Key encodes the bit slots and all timer slots (EN, TT, DN, acc) — everything except the scan counter and the input image, because the input image is replaced at the start of the next scan and therefore does not distinguish reachable successor states (Req 8.5). Encoding is mixed-radix: `key = Σ slotᵢ · Πⱼ<ᵢ radixⱼ`. When `Π radix < 2^53`, the key is a `number`; otherwise it is a decimal `string` of the same positional digits. Both are injective per Program.

### Input vector enumeration order

Input tags are sorted by name into positions `0..n-1`. For integer `m` in `0..2^n-1`, bit `i` of `m` sets tag `i`. BFS and the receipt use this fixed ascending order (Req 8.4).

### Counterexample_Trace

An ordered list of `TraceStep { input, state, snapshot }`. Step 0's `state` is the result of applying the first input to the initial state. `replayTrace` reconstructs the list from inputs alone, so a trace is fully determined by its input sequence plus the Program.

### Timer model

`TimerState { EN, TT, DN, acc, preset }` with invariant `0 ≤ acc ≤ preset`, `DN=1 ⇔ EN=1 ∧ acc=preset`, `TT=1 ⇔ EN=1 ∧ DN=0` (Req 4.5, 4.6).

### Verification_Receipt and Fuzz_Result

As declared in the interfaces above. `boundHit` is `NONE` for `SAFE`/`VIOLATION` (Req 11.5), and `MAX_DEPTH`/`MAX_STATES` for `BOUNDED_SAFE`. `counterexampleLength` is 0 when no violation exists (Req 11.1).

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Validation result is always well-formed

*For all* generated Programs (valid or deliberately corrupted), `validateProgram` returns either `{ valid: true }` or `{ valid: false, errors }` with a non-empty list in which every error carries a known `code` and a message, and a `rungId` or `tag` where the code requires one.

**Validates: Requirements 1.3**

### Property 2: Dual-coil writes are accepted

*For all* Programs whose only non-idiomatic feature is multiple Rungs writing the same bit tag (and are otherwise valid), `validateProgram` returns `{ valid: true }`.

**Validates: Requirements 1.11**

### Property 3: Initial state is fully zeroed

*For all* valid Programs, `createInitialState` returns a PLC_State in which every input tag, bit tag, and every Timer `EN`, `TT`, `DN` is 0, every Timer `acc` is 0, and `scan` is 0.

**Validates: Requirements 2.1**

### Property 4: Scan result shape and digest

*For all* valid Programs, PLC_States, and Input_Vectors, `stepScanCycle` returns a value with `nextState`, `snapshot`, and a `digest` that is a 64-character lowercase hexadecimal string.

**Validates: Requirements 2.2**

### Property 5: Input image is latched to the supplied vector

*For all* valid Programs, PLC_States, and Input_Vectors, the `inputImage` of `nextState` equals the supplied Input_Vector.

**Validates: Requirements 2.3**

### Property 6: Earlier rung writes are visible to later rungs

*For all* Programs in which rung `k` reads a bit written by an earlier rung `j < k`, within one Scan_Cycle rung `k` observes the value written by rung `j` during that same Scan_Cycle.

**Validates: Requirements 2.4**

### Property 7: Contact network matches boolean reference semantics

*For all* Contact_Networks and PLC_States, the evaluator's Rung_Condition equals an independent reference evaluation in which a series path is TRUE exactly when all its elements are TRUE and a Branch is TRUE exactly when at least one of its paths is TRUE.

**Validates: Requirements 2.5**

### Property 8: One Rung_Condition drives all of a rung's outputs

*For all* Rungs with multiple Output_Instructions, every Output_Instruction in that Rung acts on the single Rung_Condition computed before any of them execute.

**Validates: Requirements 2.7**

### Property 9: Kernel and reference evaluator agree

*For all* valid Programs, reachable PLC_States, and Input_Vectors, the compiled kernel's resulting state (decoded back to bit and timer values) equals the bit and timer values of `stepScanCycle`'s `nextState`.

**Validates: Requirements 2.5, 3.1, 4.1, 8.1**

### Property 10: Scan cycle is pure (no input mutation)

*For all* valid Programs, PLC_States, and Input_Vectors, the supplied Program, PLC_State, and Input_Vector are deep-equal to their pre-call values after `stepScanCycle` returns.

**Validates: Requirements 2.8**

### Property 11: Scan counter increments by one

*For all* valid Programs, PLC_States, and Input_Vectors, `nextState.scan` equals the input PLC_State's `scan` plus 1.

**Validates: Requirements 2.9**

### Property 12: Scan cycle is deterministic

*For all* valid Programs, PLC_States, and Input_Vectors, two calls to `stepScanCycle` with identical arguments produce deep-equal Scan_Results.

**Validates: Requirements 2.10**

### Property 13: OTE writes the rung condition

*For all* Scan_Cycles, an `OTE` instruction leaves its target bit equal to 1 when its Rung_Condition is TRUE and 0 when FALSE (subject to later writers in the same scan).

**Validates: Requirements 3.1**

### Property 14: Latch and unlatch semantics

*For all* Scan_Cycles, an `OTL` with a TRUE Rung_Condition sets its bit to 1 and with a FALSE condition leaves it unchanged, and an `OTU` with a TRUE Rung_Condition sets its bit to 0 and with a FALSE condition leaves it unchanged.

**Validates: Requirements 3.2, 3.3, 3.4, 3.5**

### Property 15: Last writer wins within a scan

*For all* Scan_Cycles in which multiple Output_Instructions write the same bit, the bit's value after the Scan_Cycle equals the effect of the last such instruction in program order.

**Validates: Requirements 3.6**

### Property 16: Latch retention

*For all* Programs and Input_Vector sequences, a bit written only by `OTL`/`OTU` instructions changes value between consecutive Scan_Cycles only when an `OTL` or `OTU` targeting that bit had a TRUE Rung_Condition during that Scan_Cycle.

**Validates: Requirements 3.7**

### Property 17: TON transition rule

*For all* Scan_Cycles, a `TON` with a TRUE Rung_Condition sets `EN=1`, sets `acc = min(acc+1, preset)`, sets `DN=1` iff the updated `acc` equals `preset`, and sets `TT=1` iff updated `EN=1` and updated `DN=0`; a `TON` with a FALSE Rung_Condition sets `EN`, `TT`, `DN`, and `acc` to 0.

**Validates: Requirements 4.1, 4.2, 4.3, 4.4**

### Property 18: Timer bounds invariant

*For all* Programs and Input_Vector sequences, every Timer satisfies `0 <= acc <= preset` after every Scan_Cycle.

**Validates: Requirements 4.5**

### Property 19: Timer status invariant

*For all* Programs and Input_Vector sequences, every Timer satisfies `DN=1` exactly when `EN=1` and `acc=preset`, and `TT=1` exactly when `EN=1` and `DN=0`, after every Scan_Cycle.

**Validates: Requirements 4.6**

### Property 20: Timer delay

*For all* Programs with a Timer of preset `P`, holding that Timer's Rung_Condition TRUE for `P` consecutive Scan_Cycles from `acc=0` yields `DN=1` after the P-th Scan_Cycle and `DN=0` after each earlier Scan_Cycle.

**Validates: Requirements 4.7**

### Property 21: Snapshot is one ordered entry per rung with correct scan

*For all* Scan_Results, the Rung_Trace_Snapshot contains exactly one entry per Rung in ascending rung index order, and its `scan` equals `nextState.scan`.

**Validates: Requirements 5.1, 5.4**

### Property 22: Snapshot consistency

*For all* Scan_Results, re-evaluating each recorded Contact from its recorded referenced bit value reproduces the recorded Contact energization, and re-evaluating the Contact_Network from the recorded Contact values reproduces the recorded Rung_Condition; each Output_Instruction entry records before/after values (including Timer `EN`, `TT`, `DN`, `acc` for `TON`).

**Validates: Requirements 5.2, 5.3, 5.5**

### Property 23: Canonical serialization ignores key and declaration order

*For all* valid Programs and any permutation of object-key order or of tag declarations within a tag category, the Canonical_Serializer output is identical.

**Validates: Requirements 6.3**

### Property 24: Digest determinism

*For all* valid Programs, computing the Circuit_Digest twice yields identical 64-character lowercase hexadecimal strings.

**Validates: Requirements 6.6**

### Property 25: Digest sensitivity

*For all* valid Programs, any single-field mutation of a rung's instruction type, referenced tag, rung order, or a Timer preset produces a different Circuit_Digest.

**Validates: Requirements 6.4, 6.7**

### Property 26: Serialization round-trip

*For all* valid Programs, serializing, then deserializing, then serializing produces output identical to the first serialization.

**Validates: Requirements 6.4, 6.8, 6.9**

### Property 27: Invariant boolean semantics

*For all* Invariants and PLC_States, `evaluateInvariant` returns the value of an independent reference boolean evaluation, with `IMPLIES(a,b) = NOT a OR b` and `MUTEX` TRUE exactly when at most one operand is TRUE.

**Validates: Requirements 7.2**

### Property 28: Rendered invariant names its tags and operators

*For all* Invariants, `renderInvariant` produces a string containing the name of every referenced tag and the operator name of every operator used.

**Validates: Requirements 7.4**

### Property 29: Binary MUTEX equals NOT-AND

*For all* PLC_States and operand pairs `(a, b)`, `MUTEX(a, b)` evaluates equal to `NOT (a AND b)`.

**Validates: Requirements 7.5**

### Property 30: Input vector enumeration order

*For all* valid Programs with `n` input tags, `enumerateInputVectors` yields exactly `2^n` distinct Input_Vectors in ascending binary order with input tags sorted by name.

**Validates: Requirements 8.4**

### Property 31: State keys are injective and dedup exploration

*For all* reachable PLC_States of a Program, the State_Key is equal for two states exactly when their bit and Timer values are equal (scan counter and input image excluded), so each distinct relevant state is expanded at most once.

**Validates: Requirements 8.5**

### Property 32: Violation trace is minimal depth

*For all* Programs and Invariants for which `verifyProgramBFS` returns `VIOLATION`, no Input_Vector sequence shorter than the returned Counterexample_Trace drives the initial state to a violating state.

**Validates: Requirements 8.1, 8.6, 8.7**

### Property 33: Explored state count respects the bound

*For all* Programs, Invariants, and bounds, the receipt's `exploredStates` is at most `maxStates`.

**Validates: Requirements 8.10**

### Property 34: Model checker is deterministic

*For all* valid Programs and Invariants, two calls to `verifyProgramBFS` with identical arguments produce Verification_Receipts and Counterexample_Traces that are deep-equal after excluding `elapsedMs`.

**Validates: Requirements 8.12**

### Property 35: Replay fidelity

*For all* Counterexample_Traces returned by the Model_Checker or the Fuzzer, replaying the Input_Vectors via `replayTrace` reproduces PLC_States and Rung_Trace_Snapshots deep-equal to those recorded in each step.

**Validates: Requirements 9.2**

### Property 36: Replay ends in a violation

*For all* Counterexample_Traces returned by the Model_Checker or the Fuzzer, the final replayed PLC_State violates the Invariant.

**Validates: Requirements 8.6, 9.3**

### Property 37: First violation only at the end (BFS)

*For all* Counterexample_Traces returned by the Model_Checker, every PLC_State before the final step satisfies the Invariant.

**Validates: Requirements 9.4**

### Property 38: Blame identifies the causal invariant tags

*For all* BFS violation traces, the tags the Blame_Analyzer identifies are exactly the Invariant-referenced tags whose final values make the Invariant evaluate FALSE.

**Validates: Requirements 10.3**

### Property 39: Blame entry sentence content

*For all* Blame_Entries, the rendered sentence contains the scan index, rung index, rung id, instruction, target tag, resulting value, and each Contact with its instruction, tag, and energization value.

**Validates: Requirements 10.6**

### Property 40: Blame ordering

*For all* Blame_Reports, entries are ordered by ascending scan index, then ascending rung index.

**Validates: Requirements 10.7**

### Property 41: Blame summary composition

*For all* Blame_Reports, the summary string contains the rendered Invariant and the entry sentences concatenated in entry order.

**Validates: Requirements 10.8**

### Property 42: Blame determinism

*For all* Counterexample_Traces and Invariants, running the Blame_Analyzer twice produces deep-equal Blame_Reports.

**Validates: Requirements 10.9**

### Property 43: Blame grounding

*For all* Blame_Entries, the rung index, rung id, target tag, and Contact values named in the entry match the corresponding entry in the Rung_Trace_Snapshot of the named scan; input-tag entries match the final Input_Vector; earlier-written tags are attributed to the scan at which they last changed.

**Validates: Requirements 10.2, 10.4, 10.5, 10.10**

### Property 44: Receipt is complete and consistent

*For all* completed verification runs, the Verification_Receipt contains every required field, `counterexampleLength` equals the length of the returned trace, `depthReached` equals the greatest Depth discovered, `circuitDigest` equals the digest `stepScanCycle` returns for the same Program, and `boundHit` is `NONE` whenever the verdict is `SAFE` or `VIOLATION`.

The verdict determines the counterexample as follows. `SAFE` and `BOUNDED_SAFE` have no counterexample: the trace is empty and `counterexampleLength` is 0. A `VIOLATION` found in a later state has a trace of length at least 1. A `VIOLATION` in the initial state itself has verdict `VIOLATION` with an empty trace (`counterexampleLength` 0, `depthReached` 0). A length of 0 therefore does not by itself mean the Program is safe, so the verdict is the authority on whether a violation exists.

**Validates: Requirements 11.1, 11.2, 11.3, 11.5**

### Property 45: Fuzzer shrink monotonicity

*For all* Fuzz_Results with outcome `VIOLATION`, the shrunk counterexample length is less than or equal to the initial counterexample length, and the returned trace is truncated at the first violating Scan_Cycle.

**Validates: Requirements 12.3, 12.4, 12.6**

### Property 46: Fuzzer is never shorter than BFS minimum

*For all* Programs and Invariants that yield both a Fuzzer `VIOLATION` and a BFS `VIOLATION`, the shrunk counterexample length is greater than or equal to the BFS Counterexample_Trace length.

**Validates: Requirements 12.7**

### Property 47: Fuzzer is deterministic

*For all* Programs, Invariants, and seeds, two calls to `fuzzProgram` with identical arguments produce deep-equal Fuzz_Results.

**Validates: Requirements 12.1, 12.8**

### Property 48: Preset faulty/fixed validity and shared inputs

*For all* Presets in the registry, both the faulty and fixed Programs pass validation and declare the same set of input tags.

**Validates: Requirements 13.6**

### Property 49: Preset blame names a differing rung

*For all* Presets, the Blame_Report for the faulty Program names at least one rung id belonging to a Rung that differs between the faulty and fixed Programs.

**Validates: Requirements 13.11**

## Error Handling

The design distinguishes three error channels, chosen per call site:

1. **Structured result objects (no throw)** — used where the caller is expected to inspect and recover:
   - `validateProgram` returns `{ valid: false, errors }` with codes `UNKNOWN_TAG`, `WRITE_TO_READONLY`, `DUPLICATE_RUNG_ID`, `DUPLICATE_TAG`, `INVALID_TIMER_PRESET`, `EMPTY_OUTPUT`, `TOO_MANY_INPUTS` (Req 1.3–1.10). `TOO_MANY_INPUTS` states the declared count and the limit of 8.
   - `verifyProgramBFS` and `fuzzProgram` return `{ ok: false, errors }` and skip all exploration/fuzzing when the Program fails validation or the Invariant references an unknown tag (Req 8.13, 12.9). The Invariant is validated with `validateInvariant` before any state is explored (Req 7.3).

2. **Thrown errors** — used for programmer misuse of the reference evaluator, where continuing would hide a bug:
   - `stepScanCycle` throws when the Program fails validation; the thrown error's message contains the validator error codes (Req 2.12).
   - `stepScanCycle` (via `assertInputVector`) throws naming the offending tag when the Input_Vector omits a declared input tag or contains an undeclared one (Req 2.11).

3. **Bounded termination (not an error)** — when BFS hits `maxDepth` or `maxStates` with states unexplored and no violation, it returns `BOUNDED_SAFE` with `boundHit` set to `MAX_DEPTH` or `MAX_STATES` (Req 8.9). This is a normal verdict, not a failure, and keeps the browser responsive by capping work at `maxStates × 2^inputs` kernel steps.

Error-handling guarantees that are also checked as properties: Property 1 (validation result always well-formed) and Property 44 (`boundHit` consistency). Specific error triggers (undeclared tag, write-to-readonly, duplicate id/tag, invalid preset, empty output, too many inputs, bad input vector, invalid program/invariant into BFS/fuzzer) are covered by example and edge-case unit tests listed in the Testing Strategy.

Determinism constraint on errors: error messages and codes are built only from Program/Invariant content, never from timing or iteration order, so Properties 12, 34, 42, and 47 (determinism) hold for error paths too.

## Testing Strategy

Property-based testing applies squarely to this feature: the engine, verifier, serializer, and SHA-256 implementation are pure functions with large structured input spaces and clear universal properties (invariants, round-trips, model equivalence, determinism). The strategy pairs `fast-check` property tests for universal behavior with Vitest example/edge/integration tests for specific triggers and performance.

### Tooling and configuration

- `vitest run` executes everything (Req 15.6); no watch mode in automation.
- `fast-check` for all property tests. Each property test runs **at least 100 iterations** with a **fixed seed** (Req 15.2, and the workspace PBT standard requiring reproducible seeds). On failure, fast-check reports the seed and shrinks to a minimal counterexample.
- Each property test is tagged with a comment in the form **Feature: plc-verifier, Property {number}: {property text}** referencing the matching property above.
- The whole suite must stay under ~5 seconds (workspace PBT standard), so property tests use the fast kernel where possible and modest `maxLen`/program-size bounds; the single 500 ms performance test is isolated.

### Test file organization (Req 15.1)

```
tests/
  arbitraries.ts            # shared fast-check generators
  purity.test.ts            # Req 14.1-14.3: grep plc/ and verifier/ for DOM/network/Math.random
  plc/
    validate.test.ts        # Req 1.4-1.10 examples/edge; Properties 1, 2
    state.test.ts           # Property 3; Req 2.11 edge
    scan.test.ts            # Properties 5, 6, 8, 10, 11, 12; Req 2.6, 2.12 edge
    outputs.test.ts         # Properties 13, 14, 15, 16
    timers.test.ts          # Properties 17, 18, 19, 20
    snapshot.test.ts        # Properties 21, 22
    kernel.test.ts          # Property 9
    contact.test.ts         # Property 7
    sha256.test.ts          # Req 6.2 reference vectors; Req 6.5 example
    canonical.test.ts       # Properties 23, 24, 25, 26
  verifier/
    invariant.test.ts       # Properties 27, 28, 29; Req 7.1 example, 7.3 edge
    bfs.test.ts             # Properties 30, 31, 32, 33, 34; Req 8.2, 8.3, 8.8, 8.9, 8.13
    replay.test.ts          # Properties 35, 36, 37; Req 9.1 example
    blame.test.ts           # Properties 38, 39, 40, 41, 42, 43; Req 10.1 example
    receipt.test.ts         # Property 44
    fuzz.test.ts            # Properties 45, 46, 47; Req 12.2, 12.5, 12.9
    perf.test.ts            # Req 8.11 performance (integration)
  presets/
    presets.test.ts         # Properties 48, 49; Req 13.1-13.10, 15.5
```

### Shared generators (`tests/arbitraries.ts`, Req 15.3)

A `validProgramArbitrary` generates Programs with 1–8 input tags, 1–6 bit tags, 0–2 Timers with presets 1–5, and 1–8 Rungs built from series and parallel Contacts referencing declared tags and Timer status bits. Generators also cover edge cases by construction: empty Contact_Networks (Req 2.6), all-whitespace-free unique names, dual-coil programs (Property 2), and single-field mutators for digest sensitivity (Property 25). An `invariantArbitrary` generates Invariants over a Program's declared tags using all node types.

### Property tests

Each correctness property above maps to exactly **one** `fast-check` property test (per the one-property-one-test rule), named and tagged with its property number. Determinism properties (12, 24, 34, 42, 47) compare two invocations with `expect(...).toEqual(...)` excluding `elapsedMs`. Model-equivalence Property 9 is the linchpin that lets BFS and the fuzzer trust the kernel. Replay properties 35–37 satisfy the workspace standard that every counterexample is independently replayed through the scan-cycle evaluator.

### Example and edge-case unit tests

- **Validator (Req 15.4):** one test per error code — `UNKNOWN_TAG`, `WRITE_TO_READONLY`, `DUPLICATE_RUNG_ID`, `DUPLICATE_TAG`, `INVALID_TIMER_PRESET` (0, -1, 1.5), `EMPTY_OUTPUT`, `TOO_MANY_INPUTS` (9 inputs).
- **SHA-256 (Req 15.4, 6.2):** assert the FIPS 180-4 digests for `""`, `"abc"`, and the 448-bit message.
- **Scan edge cases:** empty network ⇒ TRUE (2.6); invalid program ⇒ throw with codes (2.12); bad input vector ⇒ throw naming tag (2.11).
- **Invariant:** construct each node type (7.1); unknown-tag invariant ⇒ error before exploration (7.3).
- **BFS:** default bounds 15/10000 and overrides honored (8.2); violation at initial state ⇒ `VIOLATION` at depth 0 (8.3); fully-explored safe program ⇒ `SAFE` (8.8); tiny bounds ⇒ `BOUNDED_SAFE` with correct `boundHit` (8.9); invalid program/invariant ⇒ `{ ok: false }` with no exploration (8.13).
- **Fuzzer:** omitted config ⇒ 200 runs, maxLen 15 (12.2); safe program ⇒ `NO_VIOLATION_FOUND` with seed and runs (12.5); invalid input ⇒ `{ ok: false }` (12.9).

### Integration and smoke tests

- **Performance (Req 8.11, integration):** a representative near-worst-case Program (8 inputs, timers) explored to the 10,000-state bound completes within 500 ms on Node 20 under Vitest. Measured via the injected clock; asserted once, not in a property loop, to keep the suite fast and the result stable.
- **Presets (Req 13.7, 13.8, 13.10, 15.5, integration):** per preset — faulty ⇒ `VIOLATION` within 500 ms; fixed ⇒ `SAFE`/`BOUNDED_SAFE` within 500 ms; faulty trace length in 1–15 (13.9); `fuzzProgram` seed 42 ⇒ `VIOLATION` (faulty) and `NO_VIOLATION_FOUND` (fixed); counterexample replay validity.
- **Purity/platform smoke (Req 14.1–14.5, 15.1):** `purity.test.ts` greps `src/plc/` and `src/verifier/` for `window`, `document`, `TextEncoder`, Canvas/DOM identifiers, `fetch`/`XMLHttpRequest`/`http`, `Math.random`, and `Date`/`Date.now`, failing if any appear. `strict`/no-`any` and `readonly` structures are enforced by `tsc --noEmit` in `npm run build`.

### Why PBT is not used everywhere

Compile-time guarantees (1.1, 14.4, 14.5) and configuration/wiring checks (6.1, 11.4, 14.1–14.3, 15.1–15.2) do not vary with input, so they are smoke/compile checks. The 500 ms budget (8.11, 13.7, 13.8) is a performance assertion where 100 iterations add no bug-finding value over one representative run, so it is an integration test. Specific error-trigger criteria are example/edge tests because they assert one concrete outcome rather than a universal rule.
