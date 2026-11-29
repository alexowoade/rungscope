# Design Document: instrument-ui

## Overview

This design wires the already-verified RungScope engine (`src/plc/`, `src/verifier/`, `src/presets/`, specified and frozen by the `plc-verifier` spec) to a single-viewport, 1970s-bench-instrument UI. The UI is a thin, deterministic client: every PLC_State, Rung_Trace_Snapshot, Verification_Receipt, Counterexample_Trace, and Blame_Report the user sees comes from `verifyProgramBFS`, `fuzzProgram`, `replayTrace`, or `analyzeBlame`. The UI never re-implements scan-cycle or BFS logic.

New code is organized the same way the engine is: a large, pure, DOM-free functional core (state reducers, layout engines, formatters) surrounded by a thin, deliberately small impure shell (DOM wiring, Canvas drawing, the Web Audio API, the Fuzz Web Worker). This mirrors the `src/plc` / `src/verifier` split already in the codebase and is what makes Requirement 18.3's module list and Requirement 19's property-based test plan possible: the pure core runs in Vitest's Node environment with no DOM, and its properties can be fuzzed with `fast-check` exactly like the engine's own properties.

Key design decisions:

1. **Reducer-style pure cores, thin stateful wrappers.** `Session_Controller` and `Timeline_Controller` are implemented as pure `(state, command) -> state` functions plus a minimal class that holds the current state and notifies subscribers. The pure reducers are what property tests exercise directly (bounds invariants, round-trips, determinism); the class is exercised only by a handful of wiring tests. This keeps the DOM-free requirement (18.3) trivially true for the reducers and isolates the one place (`app.ts`) that needs a DOM.
2. **One pure layout function per renderer.** `Ladder_Layout` (geometry) is separate from `Ladder_Renderer` (Canvas drawing), and `Waveform_Layout` (channels/polylines in unit coordinates) is separate from `CRT_Renderer` (Canvas drawing). The layout functions take a `Program`/`Active_Timeline` and return plain data; the renderers take that data plus a `CanvasRenderingContext2D` and draw it. This is the same reason the engine splits `stepScanCycle` (semantics) from drawing: it makes the geometry and channel math independently property-testable without a DOM or a real canvas.
3. **Fuzzing lives only in a Worker, behind one narrow gate.** `fuzzProgram` is imported by exactly one file outside tests: `src/workers/fuzzWorker.ts`. `Fuzz_Client` never imports it; it only knows the `Fuzz_Protocol` message shapes. This is enforced by a static source-scan test (the same technique `tests/purity.test.ts` already uses for `src/plc`/`src/verifier`/`src/presets`), extended to cover Requirements 14.2, 14.11, 18.2–18.6.
4. **The engine decides correctness; the UI decides presentation.** Color, text, and layout rules (contact color, wire power-reach, hazard banner, blame highlighting) are all pure functions of engine output (`ContactTrace.energized`, `RungTraceEntry.condition`, `BlameEntry`, `evaluateInvariant`). None of them re-derive energization or re-run the Invariant themselves outside of calling `evaluateInvariant`/`invariantTagRefs` from the Engine_API — this is what keeps Requirement 5.8's danger-iff-violation property and the energization properties trivially true by construction and verifiable without re-implementing the engine in the UI.
5. **`Session_Controller` never calls `stepScanCycle` directly.** Every `PlcState` or `RungTraceSnapshot` the UI stores is the output of `verifyProgramBFS`, `fuzzProgram`, or `replayTrace` (Requirement 11.9). A static guard test scans `src/ui/session.ts` for any import of `../plc/scan` to keep this true as the code evolves.
6. **Cancellation is split between logic and mechanism.** `Session_Controller.selectPreset` / `toggleFix` invalidate the current fuzz `requestId` and reset `Fuzz_Telemetry` to `IDLE` synchronously (the "cancel that fuzz run" the Session_Controller is responsible for). `app.ts` additionally calls `Fuzz_Client.cancel()` in the same command so the real Worker thread is terminated (Requirement 14.6). Because `Fuzz_Client` discards any response whose `requestId` is not the latest (Requirement 14.5), the two mechanisms agree even if termination is briefly delayed.
7. **Timeline replacement is one event, not many.** Whenever `Session_Controller`'s `Active_Timeline` reference changes — for any reason (preset switch, Verify, fuzz result, Variant toggle) — `app.ts` issues a single `REPLACE` command to `Timeline_Controller` with the new length. `REPLACE` always resets `Selected_Cycle` to 0 and clears the playing flag, even when the new length equals the old one, which is what Requirement 10.16 asks for ("replaced", not "changed length").
8. **Shared pure palette and sizing helpers.** The phosphor-green palette (Requirement 1.5) and the `cssSize * devicePixelRatio`, rounded backing-store formula (Requirements 6.12, 9.1) are each implemented once, in `src/ui/palette.ts` and `src/ui/canvasSizing.ts`, and imported by both the Ladder_Renderer and the CRT_Renderer so the two canvases cannot drift out of sync with each other or with `src/style.css`.

Research notes that shaped the design:
- `import.meta.url` module Worker construction (`new Worker(new URL('../workers/fuzzWorker.ts', import.meta.url), { type: 'module' })`) is the standard Vite-compatible pattern for bundling a Worker as its own chunk; Vite rewrites the `new URL(...)` call at build time. This is why Requirement 19.13 expects `vite build` to emit the Fuzz_Worker as a separate chunk — it falls out of using this exact construction form rather than a dynamic `importScripts` or inline Blob worker.
- `window.devicePixelRatio` and `ResizeObserver` are the standard way to keep a Canvas backing store crisp on high-DPI displays; the rounding (`Math.round(cssSize * dpr)`) avoids sub-pixel backing-store sizes that blur strokes.
- The Web Audio API requires an `AudioContext` to be created or resumed inside a user-gesture event handler in all major browsers' autoplay policies, which is why Requirement 16.3 pins `AudioContext` creation to inside the `Mute_Toggle` click handler rather than at module load.

## Architecture

```mermaid
graph TD
  subgraph engine["engine (frozen, plc-verifier spec)"]
    PLC["src/plc/index.ts"]
    VER["src/verifier/index.ts"]
    PRE["src/presets/index.ts"]
  end

  subgraph core["src/ui pure core (no DOM)"]
    SESSION["session.ts: Session_Controller"]
    TIMELINE["timeline.ts: Timeline_Controller"]
    LADDERLAYOUT["ladderLayout.ts: Ladder_Layout"]
    PLAINENGLISH["plainEnglish.ts: Plain_English_Describer"]
    PLANTMAP["plantMapping.ts: Plant_Mapping"]
    AUDIOCUE["audioCue.ts: decideAudioCue"]
    PROOFDELTA["proofDelta.ts: computeProofDelta"]
    RECEIPT["receiptFormatter.ts: Receipt_Formatter"]
    PALETTE["palette.ts, canvasSizing.ts"]
  end

  subgraph crtcore["src/crt pure core (no DOM)"]
    WAVELAYOUT["waveformLayout.ts: Waveform_Layout"]
  end

  subgraph shell["impure shell (DOM / Canvas / Audio / Worker)"]
    APP["ui/app.ts: wiring"]
    BEZEL["ui/bezel.ts"]
    PLANTPANEL["ui/plantPanel.ts"]
    LADDERRENDER["ui/ladderRenderer.ts"]
    DIAG["ui/diagnosticStrip.ts"]
    AUDIOENGINE["ui/audioEngine.ts: Audio_Engine"]
    FUZZCLIENT["ui/fuzzClient.ts: Fuzz_Client"]
    KEYBOARD["ui/keyboard.ts"]
    CRTRENDER["crt/renderer.ts: CRT_Renderer"]
    MAIN["main.ts"]
  end

  subgraph workers["src/workers"]
    PROTOCOL["protocol.ts: Fuzz_Protocol"]
    FUZZWORKER["fuzzWorker.ts: Fuzz_Worker"]
  end

  PLC --> SESSION
  VER --> SESSION
  PRE --> SESSION
  VER --> PROOFDELTA
  VER --> PLAINENGLISH
  PLC --> LADDERLAYOUT
  PLC --> WAVELAYOUT
  VER --> RECEIPT

  SESSION --> APP
  TIMELINE --> APP
  APP --> BEZEL
  APP --> PLANTPANEL
  APP --> LADDERRENDER
  APP --> DIAG
  APP --> CRTRENDER
  APP --> AUDIOENGINE
  APP --> FUZZCLIENT
  APP --> KEYBOARD

  LADDERLAYOUT --> LADDERRENDER
  PLAINENGLISH --> LADDERRENDER
  PALETTE --> LADDERRENDER
  PALETTE --> CRTRENDER
  WAVELAYOUT --> CRTRENDER
  PLANTMAP --> PLANTPANEL
  PLANTMAP --> PLAINENGLISH
  AUDIOCUE --> AUDIOENGINE
  RECEIPT --> DIAG

  FUZZCLIENT --> PROTOCOL
  FUZZWORKER --> PROTOCOL
  VER -. "only this module" .-> FUZZWORKER

  MAIN --> APP
```

### Layering and purity

`src/ui/session.ts`, `timeline.ts`, `ladderLayout.ts`, `plainEnglish.ts`, `plantMapping.ts`, `receiptFormatter.ts`, `audioCue.ts`, `proofDelta.ts`, and `src/crt/waveformLayout.ts` import only from each other, from the Engine_API index modules, and from each other's plain data types — never a DOM type or DOM global (Requirement 18.3). This is enforced by extending the existing purity-guard technique (`tests/purity.test.ts`) to a second guard test, `tests/ui/purity.test.ts`, scoped to those files, checking the same DOM/Node/network/`any` rules plus two UI-specific import rules: the Engine_API may be imported only via `src/plc/index.ts`, `src/verifier/index.ts`, `src/presets/index.ts` (Requirement 18.2), and `fuzzProgram` may be imported only inside `src/workers/fuzzWorker.ts` or test files (Requirements 14.2, 14.11).

Everything else under `src/ui/`, `src/crt/`, and `src/workers/` is the impure shell: DOM queries, Canvas 2D drawing, `AudioContext`, `Worker`, `requestAnimationFrame`. These files call into the pure core for every decision and never duplicate engine or layout logic themselves.

### Determinism strategy

- The only randomness anywhere in the Instrument_UI is the fixed fuzz seed constant `FUZZ_SEED = 42` (Requirement 14.4), passed straight through to `fuzzProgram`. No module calls `Math.random` or `Date.now` (Requirement 18.4); this is covered by the same guard test as the purity rules.
- Elapsed-time telemetry (`Fuzz_Telemetry.elapsedMs`) is always `clock.now() - startedAtMs`, both readings taken through an injected `Clock` (`src/verifier/clock.ts`'s interface, reused — not re-implemented — by the UI). Tests inject a fake `Clock`, so `Session_Controller`'s elapsed-time logic is itself property-testable without real wall-clock jitter.
- Animation timing (sweep head position, scanline fade) is taken only from the `requestAnimationFrame` callback's timestamp argument, never from `performance.now()` read elsewhere.
- `Session_Controller` and `Timeline_Controller` are pure reducers over explicit arguments; two calls with the same starting state and the same command (or command sequence) produce deep-equal results. `Receipt_Formatter`, `Ladder_Layout`, `Waveform_Layout`, `Plain_English_Describer`, `decideAudioCue`, and `computeProofDelta` are all pure functions with no closed-over mutable state.

### Fuzz Worker protocol flow

```mermaid
sequenceDiagram
  participant Button as Fuzz_Button
  participant Session as Session_Controller
  participant Client as Fuzz_Client
  participant Worker as Fuzz_Worker

  Button->>Session: requestFuzz()
  Session->>Session: build FuzzConfig(seed 42, DEFAULT_FUZZ_RUNS, DEFAULT_FUZZ_MAX_LEN)
  Session->>Client: postRequest(requestId, program, invariant, config)
  Session->>Session: telemetry = RUNNING
  Client->>Worker: {type:'request', requestId, program, invariant, config}
  Worker->>Client: {type:'started', requestId}
  Worker->>Worker: fuzzProgram(program, invariant, config)
  Worker->>Client: {type:'result', requestId, result}
  Client->>Session: applyFuzzResult(requestId, result)
  Session->>Session: discard if requestId is stale, else update telemetry + Active_Timeline
```

## Components and Interfaces

### `src/ui/palette.ts` and `src/ui/canvasSizing.ts` (pure)

```ts
// palette.ts — single source for the phosphor palette (Req 1.5); src/style.css uses the same
// literal hex values for DOM elements, called out there in a comment that references this file.
export const PALETTE = {
  bezelDark: '#14171a', bezelLight: '#1c2126', crtGlass: '#06110a',
  phosphor: '#39ff14', dimPhosphor: '#1f8f3a', warning: '#ffb000', fault: '#ff3b30',
} as const;

// canvasSizing.ts — shared by Ladder_Renderer and CRT_Renderer (Req 6.12, 9.1).
export interface BackingSize { readonly widthPx: number; readonly heightPx: number; }
export function backingStoreSize(cssWidth: number, cssHeight: number, dpr: number): BackingSize;
```

### `src/ui/session.ts` — Session_Controller (pure)

```ts
export type Variant = 'FAULTY' | 'FIXED';
export type TimelineSource = 'NONE' | 'BFS' | 'FUZZ' | 'FIXED_REPLAY';
export type FuzzStatus = 'IDLE' | 'RUNNING' | 'VIOLATION_FOUND' | 'NO_VIOLATION_FOUND' | 'ERROR';

export interface ActiveTimeline {
  readonly source: TimelineSource;
  readonly variant: Variant;
  readonly steps: CounterexampleTrace; // length N; [] means N = 0
}

export interface StoredVerificationResult {
  readonly receipt: VerificationReceipt;
  readonly trace: CounterexampleTrace;
  readonly blame?: BlameReport;
}

export interface FuzzTelemetry {
  readonly status: FuzzStatus;
  readonly seed: number;
  readonly plannedRuns: number;
  readonly startedAtMs?: number;
  readonly elapsedMs: number;
  readonly runs?: number;
  readonly initialLength?: number;
  readonly shrunkLength?: number;
  readonly errorMessage?: string;
  readonly validationErrors?: readonly ValidationError[];
  readonly requestId?: string;
}

export interface LastFaultyFinding {
  readonly trace: CounterexampleTrace;
  readonly source: 'BFS' | 'FUZZ';
}

export interface VerifyError {
  readonly kind: 'VALIDATION' | 'THROWN';
  readonly message: string;
  readonly errors?: readonly ValidationError[];
}

export interface SessionState {
  readonly presetIndex: number;
  readonly variant: Variant;
  readonly activeTimeline: ActiveTimeline;
  readonly results: ReadonlyMap<string, StoredVerificationResult>; // key `${presetId}:${variant}`
  readonly lastFaultyFindings: ReadonlyMap<string, LastFaultyFinding>; // key presetId
  readonly fuzzTelemetry: FuzzTelemetry;
  readonly proofDelta?: ProofDelta;
  readonly lastVerifyError?: VerifyError;
}

export const FUZZ_SEED = 42;

export function createInitialSessionState(registry: readonly Preset[]): SessionState;

// Pure command application — everything below is a thin, stateful wrapper around this.
export type SessionCommand =
  | { readonly type: 'SELECT_PRESET'; readonly presetId: string }
  | { readonly type: 'TOGGLE_FIX' }
  | { readonly type: 'RUN_VERIFY' }
  | { readonly type: 'BEGIN_FUZZ'; readonly requestId: string; readonly nowMs: number }
  | { readonly type: 'FUZZ_RESULT'; readonly requestId: string; readonly result: FuzzResult | FuzzErrorResult; readonly nowMs: number }
  | { readonly type: 'FUZZ_FAILURE'; readonly requestId: string; readonly message: string }
  | { readonly type: 'FUZZ_TICK'; readonly nowMs: number };

export function applySessionCommand(
  state: SessionState, registry: readonly Preset[], command: SessionCommand,
): SessionState;

export function buildFuzzRequest(
  state: SessionState, registry: readonly Preset[], requestId: string,
): { readonly program: Program; readonly invariant: Invariant; readonly config: FuzzConfig };

// Thin stateful wrapper used by app.ts; holds no DOM reference.
export class SessionController {
  constructor(registry: readonly Preset[]);
  getState(): SessionState;
  subscribe(listener: (state: SessionState) => void): () => void;
  dispatch(command: SessionCommand): void;
  buildFuzzRequest(requestId: string): ReturnType<typeof buildFuzzRequest>;
}
```

`applySessionCommand` is the one function every Session_Controller property test calls directly. `SELECT_PRESET` and `TOGGLE_FIX` both invalidate `fuzzTelemetry.requestId` and reset `fuzzTelemetry.status` to `IDLE` when a fuzz run is `RUNNING` (Requirements 2.3, 2.8), satisfying "cancel that fuzz run" at the logic layer; `app.ts` is responsible for also calling `Fuzz_Client.cancel()`.

`TOGGLE_FIX` to `FIXED` looks up `lastFaultyFindings.get(presetId)`. If present, it sets `activeTimeline` to `replayTrace(preset.fixed, inputsOf(finding.trace))` with source `FIXED_REPLAY` (Requirement 11.5), and computes `proofDelta` once both a `FAULTY` and `FIXED` `StoredVerificationResult` exist for the preset, running `verifyProgramBFS` with `DEFAULT_BOUNDS` for whichever is missing (Requirement 13.1). If absent, it runs `verifyProgramBFS` on `preset.faulty` first (storing the result and, on `VIOLATION`, the finding), then applies the same rule (Requirement 11.6). `TOGGLE_FIX` to `FAULTY` restores `lastFaultyFindings.get(presetId)`'s trace with its original source, if present, else leaves the timeline at `NONE` (Requirement 11.7).

### `src/ui/timeline.ts` — Timeline_Controller (pure)

```ts
export const PLAYBACK_PERIOD_MS = 250;

export interface TimelineState {
  readonly selectedCycle: number;
  readonly playing: boolean;
  readonly length: number; // N
  readonly accumulatedMs: number;
}

export type TimelineCommand =
  | { readonly type: 'REPLACE'; readonly length: number }
  | { readonly type: 'STEP_FORWARD' }
  | { readonly type: 'STEP_BACK' }
  | { readonly type: 'PLAY' }
  | { readonly type: 'PAUSE' }
  | { readonly type: 'SCRUB'; readonly cycle: number }
  | { readonly type: 'TICK'; readonly deltaMs: number };

export function createTimelineState(length: number): TimelineState;
export function applyTimelineCommand(state: TimelineState, command: TimelineCommand): TimelineState;

/** Req 10.11: floor((x - plotLeft) / columnWidth), clamped to 0..length. */
export function scrubColumnFromX(
  x: number, plotLeft: number, columnWidth: number, length: number,
): number;

export class TimelineController {
  constructor(initialLength?: number);
  getState(): TimelineState;
  subscribe(listener: (state: TimelineState) => void): () => void;
  dispatch(command: TimelineCommand): void;
}
```

### `src/ui/ladderLayout.ts` — Ladder_Layout (pure)

```ts
export interface SymbolBox {
  readonly rungIndex: number;
  readonly kind: 'contact' | 'output';
  readonly contactIndex?: number; // position in that RungTraceEntry's contacts[] (Req 6.9)
  readonly outputIndex?: number;  // position in Rung.outputs[]
  readonly x: number; readonly y: number; readonly width: number; readonly height: number;
  readonly mnemonic: string;      // ']['  ']/['  '( )'  '(L)'  '(U)'  or a TON box label
  readonly tagLabel: string;
}
export interface WireSegment {
  readonly rungIndex: number;
  readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number;
  /** Indexes into that rung's `contacts[]` that must all be energized for this segment to carry power. */
  readonly dependsOnContacts: readonly number[];
}
export interface RungGeometry {
  readonly index: number; readonly id: string;
  readonly y: number; readonly height: number;
  readonly symbolBoxes: readonly SymbolBox[];
  readonly wires: readonly WireSegment[];
}
export interface LadderLayout {
  readonly rungs: readonly RungGeometry[];
  readonly width: number; readonly height: number;
  readonly leftRailX: number; readonly rightRailX: number;
}

export function computeLadderLayout(program: Program): LadderLayout;
export function mnemonicFor(instr: Contact | OutputInstruction): string; // Req 6.4
```

### `src/ui/ladderRenderer.ts` — Ladder_Renderer (impure: Canvas + hover)

Draws a `LadderLayout` plus one `RungTraceSnapshot` (or the de-energized, `ACC=0` state at T=0) using `PALETTE`. Energization color rules (Requirement 7.3–7.6) and blame highlighting (7.8, 7.9) are implemented as small exported pure helper functions so they are property-testable without a canvas:

```ts
export function contactColor(energized: boolean): string;
export function wireIsPowered(contacts: readonly ContactTrace[], dependsOnContacts: readonly number[]): boolean;
export function railColor(rungCondition: boolean): string;
export function outputColor(output: OutputTrace, rungCondition: boolean): string;
export function isBlamedRung(rungIndex: number, blame: BlameReport | undefined): boolean;
export function isBlamedContact(rungIndex: number, contactIndex: number, blame: BlameReport | undefined): boolean;
export function accessibleSummary(timeline: ActiveTimeline, selectedCycle: number): string; // Req 7.11

export function drawLadder(
  ctx: CanvasRenderingContext2D, layout: LadderLayout, program: Program,
  snapshot: RungTraceSnapshot | undefined, blame: BlameReport | undefined,
): void;
export function hitTestSymbolBox(layout: LadderLayout, x: number, y: number): SymbolBox | undefined;
```

### `src/ui/plainEnglish.ts` — Plain_English_Describer (pure)

```ts
export function describeContact(contact: Contact, mapping: PlantMapping): string;     // Req 8.1 (XIC/XIO)
export function describeOutput(
  output: OutputInstruction, timer: TimerDecl | undefined, mapping: PlantMapping,
): string;                                                                              // Req 8.1 (OTE/OTL/OTU/TON)
export function tagLabel(tagName: string, mapping: PlantMapping): string;               // Req 8.2
export function timerStatusLabel(status: TimerStatusBit): 'enabled' | 'timing' | 'done'; // Req 8.3
export function describeTooltip(
  kind: 'contact' | 'output', box: SymbolBox, program: Program, mapping: PlantMapping,
  state: PlcState,
): string;                                                                              // Req 8.4
```

### `src/ui/plantMapping.ts` — Plant_Mapping (pure)

```ts
export type PlantIndicatorKind = 'input' | 'bit';
export interface PlantIndicatorSpec {
  readonly tag: string; readonly label: string; readonly kind: PlantIndicatorKind;
}
export type PlantMapping = readonly PlantIndicatorSpec[];

/** One entry per Preset id (Req 5.1, 5.2, 5.3). */
export const PLANT_MAPPINGS: Readonly<Record<string, PlantMapping>>;

export function plantLabelFor(tag: string, mapping: PlantMapping): string | undefined;
export interface PlantIndicatorState { readonly spec: PlantIndicatorSpec; readonly value: Bit; readonly danger: boolean; }
export function plantIndicatorStates(
  mapping: PlantMapping, state: PlcState, dangerTags: ReadonlySet<string>,
): readonly PlantIndicatorState[];                                                       // Req 5.1, 5.4, 5.6, 5.9
export function isViolatingCycle(invariant: Invariant, state: PlcState): boolean;        // Req 5.8, used by many panels
```

### `src/ui/plantPanel.ts` and `src/ui/bezel.ts` and `src/ui/diagnosticStrip.ts` (impure: DOM)

Thin DOM-rendering modules. Each takes the relevant slice of `SessionState`/`TimelineState` plus the pure formatter output above and sets `textContent`/`className`/`aria-*` attributes; none contains branching business logic that isn't already expressed as a pure function (so that logic stays testable without `jsdom`).

### `src/crt/waveformLayout.ts` — Waveform_Layout (pure)

```ts
export type ChannelKind = 'input' | 'bit' | 'timerDone';
export interface WaveformVertex { readonly x: number; readonly y: number; } // y in [row, row+1]
export interface Channel {
  readonly kind: ChannelKind; readonly tag: string; readonly label: string;
  readonly row: number; readonly points: readonly WaveformVertex[];
}
export interface WaveformLayout { readonly channels: readonly Channel[]; readonly columns: number; } // N+1

export function computeWaveformLayout(
  program: Program, timeline: ActiveTimeline, mapping: PlantMapping,
): WaveformLayout;                                                                        // Req 9.4, 9.5, 9.6, 9.13, 9.14

export function playheadX(selectedCycle: number, columnWidth: number): number;            // Req 9.9
export function firstViolatingCycle(invariant: Invariant, timeline: ActiveTimeline): number | undefined;
export function faultCursorX(cycle: number, columnWidth: number): number;                 // Req 9.10
export function columnWidthFor(columns: number, plotWidth: number): number;               // Req 9.15
```

### `src/crt/renderer.ts` — CRT_Renderer (impure: Canvas)

Draws the graticule, each `Channel` polyline, scanlines, the playhead, the fault cursor, and (while playing) a brighter sweep head with a fading trail, all using `backingStoreSize` and `PALETTE`. Schedules redraws with `requestAnimationFrame`, continuing while `Fuzz_Telemetry.status === 'RUNNING'` or the Timeline_Controller's `playing` flag is set.

### `src/ui/audioCue.ts` — `decideAudioCue` (pure)

```ts
export type AudioCue = 'NONE' | 'RELAY_CLICK' | 'ALARM';
export function decideAudioCue(
  previousCycle: number, nextCycle: number, violatingAtNext: boolean, muted: boolean,
): AudioCue;                                                                              // Req 16.4-16.7
export function muteLabel(muted: boolean): string;                                        // "Sound: OFF" / "Sound: ON", Req 16.2
```

### `src/ui/audioEngine.ts` — Audio_Engine (impure: Web Audio API)

```ts
export class AudioEngine {
  constructor(contextFactory?: () => AudioContext);
  readonly available: boolean; // false if no AudioContext constructor exists (Req 16.11)
  unmute(): void;              // creates/resumes the AudioContext; call only from a click handler (Req 16.3)
  mute(): void;
  playCue(cue: AudioCue): void; // synthesizes RELAY_CLICK (<=40ms, gain<=0.1) or ALARM (<=600ms, 80-240Hz, gain<=0.15)
}
```

Tests inject a fake `AudioContext`/`OscillatorNode`/`GainNode` factory (via `contextFactory`) that records scheduled `frequency.value`, `gain.value`, and `start`/`stop` offsets, so the synthesis-parameter properties (Requirement 16.8, 16.9) run without real audio hardware.

### `src/ui/proofDelta.ts` — `computeProofDelta` (pure)

```ts
export interface VariantSummary {
  readonly verdict: Verdict; readonly circuitDigest: string;
  readonly exploredStates: number; readonly depthReached: number;
  readonly boundHit: BoundHit; readonly counterexampleLength: number;
}
export type ReplayOutcome =
  | { readonly kind: 'HOLDS'; readonly cycles: number }
  | { readonly kind: 'VIOLATED'; readonly atCycle: number };
export interface ProofDelta {
  readonly faulty: VariantSummary; readonly fixed: VariantSummary;
  readonly replay: ReplayOutcome;
  readonly fixHolds: boolean; // Req 13.4, 13.6
}

export function computeProofDelta(
  faultyResult: StoredVerificationResult, fixedResult: StoredVerificationResult,
  replayTimeline: CounterexampleTrace, invariant: Invariant,
): ProofDelta;
export function proofDeltaHeading(delta: ProofDelta): { readonly text: string; readonly color: string };
```

### `src/ui/receiptFormatter.ts` — Receipt_Formatter (pure)

```ts
export interface ExportedReceipt {
  readonly schemaVersion: 1;
  readonly presetId: string; readonly presetTitle: string; readonly variant: Variant;
  readonly circuitDigest: string; readonly verdict: Verdict; readonly invariant: string;
  readonly exploredStates: number; readonly depthReached: number;
  readonly maxDepth: number; readonly maxStates: number; readonly boundHit: BoundHit;
  readonly truncated: boolean; readonly counterexampleLength: number; readonly elapsedMs: number;
  readonly counterexample: readonly InputVector[]; readonly blameSummary: string;
  readonly fuzz?: { readonly seed: number; readonly runs: number; readonly initialLength: number; readonly shrunkLength: number };
  readonly proofDelta?: ProofDelta;
}

export function buildExportedReceipt(
  preset: Preset, variant: Variant, result: StoredVerificationResult,
  fuzzTelemetry?: FuzzTelemetry, proofDelta?: ProofDelta,
): ExportedReceipt;                                                                        // Req 17.3-17.6
export function formatReceiptJson(receipt: ExportedReceipt): string;                       // Req 17.7
export function parseReceiptJson(text: string): { ok: true; receipt: ExportedReceipt } | { ok: false; error: string }; // Req 17.11
export function formatReceiptMarkdown(receipt: ExportedReceipt): string;                   // Req 17.8
export function receiptFileBaseName(receipt: ExportedReceipt): string;                     // Req 17.13
```

### `src/workers/protocol.ts` — Fuzz_Protocol (pure types)

```ts
export interface FuzzRequestMessage {
  readonly type: 'request'; readonly requestId: string;
  readonly program: Program; readonly invariant: Invariant; readonly config: FuzzConfig;
}
export interface FuzzStartedMessage { readonly type: 'started'; readonly requestId: string; }
export interface FuzzResultMessage { readonly type: 'result'; readonly requestId: string; readonly result: FuzzResult | FuzzErrorResult; }
export interface FuzzFailureMessage { readonly type: 'failure'; readonly requestId: string; readonly message: string; }
export type FuzzResponseMessage = FuzzStartedMessage | FuzzResultMessage | FuzzFailureMessage;
```

### `src/workers/fuzzWorker.ts` — Fuzz_Worker (impure: Worker global scope)

```ts
// self.onmessage receives a FuzzRequestMessage, posts 'started', then runs fuzzProgram
// synchronously and posts 'result', or catches a thrown error and posts 'failure'.
// The only module outside tests importing `fuzzProgram` from the Engine_API (Req 14.2, 14.11).
```

### `src/ui/fuzzClient.ts` — Fuzz_Client (impure: Worker lifecycle)

```ts
export class FuzzClient {
  constructor(
    createWorker?: () => Worker, // defaults to the real module-Worker constructor; overridable in tests
  );
  readonly supported: boolean; // false if constructing the real Worker threw (Req 14.9)
  post(request: FuzzRequestMessage, handlers: {
    onStarted?: (requestId: string) => void;
    onResult: (requestId: string, result: FuzzResult | FuzzErrorResult) => void;
    onFailure: (requestId: string, message: string) => void;
  }): void;                                                                                // discards stale responses (Req 14.5)
  cancel(): void;                                                                           // terminates and clears the Worker (Req 14.6)
}
```

### `src/ui/keyboard.ts` (impure: DOM key events)

```ts
export function isTextEntryFocused(target: EventTarget | null): boolean; // Req 10.14
export function wireArrowKeys(
  root: Document, onStepForward: () => void, onStepBack: () => void,
): () => void; // returns an unsubscribe function, Req 10.12, 10.13
```

### `src/ui/app.ts` and `src/main.ts`

`app.ts` exports `mountInstrument(root: HTMLElement): void`, the only function that touches all five regions. It constructs `SessionController`, `TimelineController`, `FuzzClient`, `AudioEngine`, subscribes each panel module to the relevant controller, and wires the `REPLACE` timeline command on every `SessionState.activeTimeline` identity change. `main.ts` looks up `#app`, throws `new Error('...#app...')` if missing (Requirement 1.8), and calls `mountInstrument`.

## Data Models

### Session state key

`StoredVerificationResult`s are kept in a `Map<string, StoredVerificationResult>` keyed by `` `${presetId}:${variant}` `` (Requirement 4.8); `LastFaultyFinding`s are kept in a separate `Map<string, LastFaultyFinding>` keyed only by `presetId`, independent of `Variant` (Requirement 11.8), and are never cleared by `SELECT_PRESET` or `TOGGLE_FIX` — only overwritten by a newer `BFS` or `FUZZ` finding for the same preset.

### Active_Timeline length and N

`ActiveTimeline.steps` is exactly the `CounterexampleTrace` the engine returned (or `[]` for source `NONE`); its length is `N`. `Timeline_Controller`'s `length` field is always kept equal to this `N` by the `REPLACE` command issued from `app.ts`; `Timeline_Controller` never computes `N` itself from anything but the `length` argument it is given.

### Ladder_Layout geometry

Coordinates are in CSS pixels at a nominal canvas size; `Ladder_Renderer` scales by `backingStoreSize`. `SymbolBox.contactIndex` is the index into the real `RungTraceEntry.contacts[]` array for that rung (not a recomputed index), so Requirement 6.9's ordering property can compare `LadderLayout` directly against values produced by `stepScanCycle`/`replayTrace` with no re-derivation.

### Waveform_Layout unit coordinates

`Channel.points[].x` ranges over `0..columns` (`columns = N+1`); `y` is `row` (value 0) or `row + 1` (value 1), so a Channel's polyline never leaves its own unit row regardless of how many channels exist. `CRT_Renderer` is the only place unit coordinates are scaled to canvas pixels.

### Fuzz_Telemetry and the request id

`FuzzTelemetry.requestId` names the one in-flight (or most recently applied) request. `SessionState` treats any `FUZZ_RESULT`/`FUZZ_FAILURE` command whose `requestId` does not match `fuzzTelemetry.requestId` as a no-op (Requirement 14.5); `SELECT_PRESET`/`TOGGLE_FIX` clear it when cancelling.

### ExportedReceipt

A plain, JSON-serializable record (Requirement 17.4). `fuzz` and `proofDelta` are present exactly when the corresponding optional argument to `buildExportedReceipt` is supplied and, for `fuzz`, the telemetry status is `VIOLATION_FOUND` or `NO_VIOLATION_FOUND` (a "finished" status per Requirement 17.5). `counterexample` is the `input` field of each `TraceStep`, in order.

### Fuzz_Protocol messages

Every message carries the `requestId` of the request it answers (or originated), so `Fuzz_Client` never needs a secondary correlation mechanism; this is what makes stale-response discarding (Requirement 14.5) a pure string comparison.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Preset selection resets derived session state

*For all* `SessionState` values (with any `activeTimeline`, `fuzzTelemetry`, or `proofDelta`) and any target preset id in the registry, applying `SELECT_PRESET` sets `variant` to `FAULTY`, `activeTimeline` to source `NONE`, `fuzzTelemetry.status` to `IDLE`, and `proofDelta` to `undefined`.

**Validates: Requirements 2.2, 13.8**

### Property 2: Changing preset or variant cancels an in-progress fuzz run

*For all* `SessionState` values with `fuzzTelemetry.status === 'RUNNING'`, applying `SELECT_PRESET` or `TOGGLE_FIX` results in `fuzzTelemetry.status !== 'RUNNING'` and a `requestId` that no longer matches the run's original `requestId`.

**Validates: Requirements 2.3, 2.8**

### Property 3: Fix toggle flips the Variant

*For all* `SessionState` values, applying `TOGGLE_FIX` sets `variant` to `FIXED` when it was `FAULTY` and to `FAULTY` when it was `FIXED`, and applying it twice in a row restores the original Variant.

**Validates: Requirements 2.4, 2.5**

### Property 4: Bezel text matches the active preset's metadata

*For all* Presets and Variants, the Bezel_Bar's rendered text contains `Preset.meta.hazard`, and additionally contains `Preset.meta.fix` exactly when the Variant is `FIXED`.

**Validates: Requirements 2.9**

### Property 5: Digest badge always reflects the active program

*For all* Presets and Variants, the Digest_Badge's displayed text equals the first 12 characters of `circuitDigest(Active_Program)`, its tooltip and accessible name equal the full digest, and it names the Variant as `FAULTY` or `FIXED`.

**Validates: Requirements 3.1, 3.2, 3.3, 3.4**

### Property 6: Verify applies the BFS result consistently

*For all* valid Programs and Invariants, `RUN_VERIFY` stores a `StoredVerificationResult` whose `receipt`, `trace`, and `blame` are deep-equal to what `verifyProgramBFS` returns directly for the same arguments, and updates `activeTimeline` to that trace with source `BFS` and `variant` unchanged only when the Verdict is `VIOLATION` and the Variant is `FAULTY`; for `SAFE` or `BOUNDED_SAFE`, `activeTimeline` is left unchanged.

**Validates: Requirements 4.1, 4.4, 4.5**

### Property 7: Diagnostic strip formatter faithfully reports a receipt

*For all* `VerificationReceipt` values, the Diagnostic_Strip's rendered verdict, `exploredStates`, `depthReached`, `elapsedMs`, and invariant text match the receipt's fields, and when `truncated` is `true` the rendered verdict is `BOUNDED_SAFE` together with `boundHit`, `maxDepth`, and `maxStates`.

**Validates: Requirements 4.2, 4.3**

### Property 8: Invalid Verify input leaves session state unchanged

*For all* Programs and Invariants for which `verifyProgramBFS` returns `{ ok: false, errors }`, `RUN_VERIFY` leaves `activeTimeline` and every stored `StoredVerificationResult` unchanged and sets `lastVerifyError` to those errors.

**Validates: Requirements 4.6**

### Property 9: Verification results persist per preset and variant across switches

*For all* sequences of `SELECT_PRESET`, `TOGGLE_FIX`, and `RUN_VERIFY` commands, the stored result for a given `(presetId, variant)` pair, once set, is unchanged by any later command that does not itself target that same pair with a new `RUN_VERIFY`.

**Validates: Requirements 4.8**

### Property 10: Active timeline sourcing for NONE, FUZZ, and FIXED results

*For all* `SessionState` values: while `activeTimeline.source` is `NONE`, the displayed state is the initial `PlcState` of the Active_Program with `N = 0`; applying `FUZZ_RESULT` with a `VIOLATION` outcome sets `activeTimeline` to the shrunk trace with source `FUZZ`; applying it with `NO_VIOLATION_FOUND` leaves `activeTimeline` unchanged.

**Validates: Requirements 11.1, 11.3, 11.4**

### Property 11: Variant toggle sources the timeline via replay or restoration

*For all* Presets and all sequences of findings recorded in `lastFaultyFindings`: `TOGGLE_FIX` to `FIXED` sets `activeTimeline` to `replayTrace(preset.fixed, inputs)` with source `FIXED_REPLAY`, where `inputs` is the `input` field of each step of the remembered faulty trace (running `verifyProgramBFS` on `preset.faulty` first, and recording its finding, when none is remembered yet); `TOGGLE_FIX` to `FAULTY` restores the remembered trace with its original source.

**Validates: Requirements 11.5, 11.6, 11.7**

### Property 12: Last faulty finding per preset follows last-write-wins

*For all* sequences of `BFS` and `FUZZ` findings (each either a violation or not) applied to a given preset, `lastFaultyFindings.get(presetId)` after the sequence equals the most recent violating finding in that sequence, independent of earlier findings or of findings for other presets.

**Validates: Requirements 11.8**

### Property 13: Stimulus-equivalence between faulty and fixed replay

*For all* three Presets, replaying the remembered faulty Counterexample_Trace's inputs against `Preset.faulty` ends in a Violating_Cycle, and replaying the same inputs against `Preset.fixed` produces an Active_Timeline of equal length.

**Validates: Requirements 11.10**

### Property 14: Blame readout is a faithful pass-through

*For all* `BlameReport` values, the Blame_Readout's rendered text contains the report's `summary` and one line per entry equal to that entry's `sentence`, in `analyzeBlame`'s order, with no added or reworded text.

**Validates: Requirements 12.1, 12.6**

### Property 15: Blame source selection matches the Active_Timeline source

*For all* `SessionState` values with `activeTimeline.source === 'BFS'`, the displayed Blame_Report equals the stored result's `blame` field; for `activeTimeline.source === 'FUZZ'`, it equals `analyzeBlame(activeTimeline.steps, invariant)`.

**Validates: Requirements 12.2, 12.3**

### Property 16: Non-violating replay text names the invariant and length

*For all* Presets and non-violating replayed Active_Timelines of length N, the Blame_Readout's text contains `renderInvariant(invariant)` and the number N.

**Validates: Requirements 12.5**

### Property 17: Toggling to FIXED computes a well-formed Proof_Delta

*For all* three Presets, regardless of which `StoredVerificationResult`s already exist, applying `TOGGLE_FIX` to `FIXED` leaves both `(presetId, FAULTY)` and `(presetId, FIXED)` results populated and sets `proofDelta` to a value whose `faulty`/`fixed` summaries match those two results and whose `replay` matches the replay outcome.

**Validates: Requirements 13.1, 13.2**

### Property 18: Proof Delta banner heading follows the verdict and replay combination

*For all* `ProofDelta` values, `proofDeltaHeading` returns "FIX HOLDS" in phosphor green exactly when the faulty Verdict is `VIOLATION`, the fixed Verdict is `SAFE` or `BOUNDED_SAFE`, and the replay `HOLDS`; it returns "FIX FAILS" in `#ff3b30` exactly when the fixed Verdict is `VIOLATION` or the replay is `VIOLATED`; and when the fixed Verdict is `BOUNDED_SAFE`, the rendered banner additionally shows that result's `maxDepth` and `maxStates`.

**Validates: Requirements 13.3, 13.4, 13.5, 13.6**

### Property 19: Proof Delta is deterministic

*For all* pairs of `StoredVerificationResult`s and a replay timeline, calling `computeProofDelta` twice with identical arguments produces deep-equal results, with `elapsedMs` excluded from the comparison.

**Validates: Requirements 13.10**

### Property 20: Fuzz request construction and RUNNING transition

*For all* Presets and Variants, `buildFuzzRequest` returns a request whose `program` and `invariant` equal the Active_Program and the Active_Preset's invariant, and whose `config` is `{ seed: 42, runs: DEFAULT_FUZZ_RUNS, maxLen: DEFAULT_FUZZ_MAX_LEN }`; applying `BEGIN_FUZZ` with that request's id sets `fuzzTelemetry.status` to `RUNNING` and `fuzzTelemetry.requestId` to that id.

**Validates: Requirements 14.4**

### Property 21: Stale fuzz responses are discarded

*For all* sequences of `BEGIN_FUZZ` commands (each assigning a new `requestId`) followed by a `FUZZ_RESULT` or `FUZZ_FAILURE` whose `requestId` is not the latest, applying that command leaves `fuzzTelemetry` unchanged.

**Validates: Requirements 14.5**

### Property 22: Fuzz error surfaces set ERROR and show the error content

*For all* error messages, applying `FUZZ_FAILURE` with the latest `requestId` sets `fuzzTelemetry.status` to `ERROR` and `errorMessage` to that message; for all `FuzzErrorResult` values, applying `FUZZ_RESULT` with the latest `requestId` and that result records every one of its `ValidationError` codes and messages for display.

**Validates: Requirements 14.8, 14.10**

### Property 23: Fuzz button enablement and telemetry readout formatter

*For all* `FuzzTelemetry` values, the Fuzz_Button is disabled exactly when `status === 'RUNNING'`, and the Fuzz_Telemetry_Readout's text matches the status: `RUNNING` shows "FUZZING" with the seed, planned runs, and elapsed milliseconds; `VIOLATION_FOUND` shows the seed, `runs`, "shrunk `initialLength` → `shrunkLength` cycles", and elapsed milliseconds; `NO_VIOLATION_FOUND` shows "No violation found" with the seed and `runs`; `IDLE` shows "Fuzzer idle" with the configured seed.

**Validates: Requirements 14.7, 15.1, 15.3, 15.5, 15.6**

### Property 24: Fuzz result stores the correct telemetry fields per outcome

*For all* `FuzzResult` values, applying `FUZZ_RESULT` with the latest `requestId` and an outcome of `VIOLATION` sets `status` to `VIOLATION_FOUND` and stores `seed`, `runs`, `initialLength`, `shrunkLength`, and `elapsedMs`; an outcome of `NO_VIOLATION_FOUND` sets `status` to `NO_VIOLATION_FOUND` and stores `seed`, `runs`, and `elapsedMs`.

**Validates: Requirements 15.2, 15.4**

### Property 25: Fuzz telemetry determinism

*For all* identical Programs, Invariants, and seeds, two fuzz runs produce `FuzzTelemetry` with identical `runs`, `initialLength`, and `shrunkLength`; only `elapsedMs` may differ.

**Validates: Requirements 15.8**

### Property 26: Elapsed fuzz time is two clock readings apart

*For all* sequences of injected `Clock.now()` values, `FUZZ_TICK`'s computed `elapsedMs` equals the latest reading minus the `startedAtMs` reading recorded by `BEGIN_FUZZ`.

**Validates: Requirements 15.9**

### Property 27: Plant indicator formatter reflects state and conveys it as text

*For all* Plant_Mappings and `PlcState` values, `plantIndicatorStates` returns one `PlantIndicatorState` per mapping entry whose `value` equals the state's value for that tag (using the initial state at T=0), whose `danger` is `true` exactly when the tag is in the supplied danger-tag set, and whose rendered text differs between a danger and a non-danger state regardless of color.

**Validates: Requirements 5.1, 5.4, 5.6, 5.9**

### Property 28: Danger-iff-violation

*For all* Programs, Invariants, and Active_Timelines, the Hazard_Banner reads "DANGER" at a Cycle exactly when `evaluateInvariant(invariant, state)` returns `false` for that Cycle's `PlcState`, and reads "NO HAZARD AT THIS CYCLE" otherwise.

**Validates: Requirements 5.5, 5.6, 5.7, 5.8**

### Property 29: Ladder layout ordering

*For all* valid Programs, `computeLadderLayout`'s `rungs` are ordered by ascending `y` in exactly `Program.rungs` order between `leftRailX` and `rightRailX`; within a Rung, Contact symbol boxes are ordered left-to-right matching series order with parallel Branch paths stacked at distinct y-offsets; Output_Instruction symbol boxes are positioned to the right of every Contact box of that Rung and stacked top-to-bottom in `outputs` order.

**Validates: Requirements 6.1, 6.2, 6.3**

### Property 30: Mnemonic and TON ACC/PRE text correctness

*For all* Contacts and Output_Instructions, `mnemonicFor` returns `][` for `XIC`, `]/[` for `XIO`, `( )` for `OTE`, `(L)` for `OTL`, `(U)` for `OTU`, and a labeled box for `TON`; for all `OutputTrace`/`TimerDecl` pairs naming a `TON`, the rendered box text contains the Timer name and `ACC`/`PRE` followed by `after.acc` and `TimerDecl.preset`.

**Validates: Requirements 6.4, 6.5, 7.7**

### Property 31: Every symbol and rung header carries required labels

*For all* valid Programs, every `SymbolBox`'s rendered label contains its mnemonic, its `tagLabel`, and a non-empty Plain_English_Description sub-label, and every `RungGeometry`'s header text contains its `index` and `id`.

**Validates: Requirements 6.6, 6.7**

### Property 32: Ladder layout completeness and non-overlap

*For all* valid Programs, `computeLadderLayout` produces exactly one `SymbolBox` per Contact and one per Output_Instruction, and no two `SymbolBox` rectangles of the returned layout overlap.

**Validates: Requirements 6.8**

### Property 33: Contact order matches the engine's trace order

*For all* valid Programs and their real `RungTraceEntry` values (from `stepScanCycle`/`replayTrace`), each Rung's Contact `SymbolBox`es are listed in the same order as that Rung's `contacts[]` array.

**Validates: Requirements 6.9**

### Property 34: Pure layout determinism

*For all* valid Programs, two calls to `computeLadderLayout` with the same Program produce deep-equal `LadderLayout`s; for all Programs and Active_Timelines, two calls to `computeWaveformLayout` with the same arguments produce deep-equal `WaveformLayout`s.

**Validates: Requirements 6.10, 9.14**

### Property 35: Canvas backing-store sizing formula

*For all* positive CSS sizes and device pixel ratios, `backingStoreSize` returns `{ widthPx, heightPx }` equal to `Math.round(cssWidth * dpr)` and `Math.round(cssHeight * dpr)`.

**Validates: Requirements 6.12, 9.1**

### Property 36: Selected cycle reads the correct trace step

*For all* Active_Timelines of length N and Selected_Cycle `k` in `1..N`, the Ladder_Renderer's displayed `RungTraceSnapshot` is `activeTimeline.steps[k-1].snapshot`.

**Validates: Requirements 7.1**

### Property 37: Energization color mapping

*For all* `ContactTrace`, `RungTraceEntry`, and `OutputTrace` values: `contactColor` returns phosphor green exactly when `energized` is `true`; `wireIsPowered` returns `true` exactly when every contact index it depends on is energized; `railColor` returns phosphor green exactly when `condition` is `true`; and `outputColor` returns phosphor green for an `OTE` exactly when `after.bit === 1`, for an `OTL`/`OTU` exactly when the Rung's `condition` is `true`, and for a `TON` exactly when `after.EN === 1`.

**Validates: Requirements 7.3, 7.4, 7.5, 7.6**

### Property 38: Blame highlighting marks exactly the named rungs and contacts

*For all* `BlameReport` values, `isBlamedRung` returns `true` for a rung index exactly when some `BlameEntry` names that `rungIndex >= 0`, and `isBlamedContact` returns `true` for a rung/contact index pair exactly when some `BlameEntry` for that rung lists that contact index.

**Validates: Requirements 7.8, 7.9**

### Property 39: Accessible ladder summary content

*For all* Active_Timelines and Selected_Cycles, `accessibleSummary` returns text naming the Selected_Cycle, the total cycle count N, and the ids of every Rung whose `condition` is `true` at that cycle.

**Validates: Requirements 7.11**

### Property 40: Plain_English_Describer correctness, totality, and determinism

*For all* Contacts, Output_Instructions, Timer status bits, and Plant_Mappings: the returned sentence states the documented meaning for each of `XIC`, `XIO`, `OTE`, `OTL`, `OTU`, `TON`; it names each tag by its Plant_Mapping label when present and by the underscore-replaced tag name otherwise; it names `EN`/`TT`/`DN` as "enabled"/"timing"/"done"; and two calls with identical arguments return equal, non-empty strings.

**Validates: Requirements 8.1, 8.2, 8.3, 8.6**

### Property 41: Tooltip content assembly

*For all* symbol boxes, Programs, Plant_Mappings, and `PlcState` values, `describeTooltip` returns text containing the instruction's mnemonic, its Plain_English_Description, and the current value of its referenced tag.

**Validates: Requirements 8.4**

### Property 42: Waveform channel order and value sourcing

*For all* valid Programs, `computeWaveformLayout`'s `channels` list one Channel per input tag, then one per bit tag, then one per Timer `DN` status bit, each labeled by its Plant_Mapping label or tag name, and each Channel's value at Cycle T equals `inputImage`/`bits`/`timers[name].DN` of the `PlcState` at that Cycle (the initial state at T=0).

**Validates: Requirements 9.4, 9.6**

### Property 43: Waveform polyline shape and bounds

*For all* Active_Timelines of length N, every Channel's polyline holds one value across each full column T, has a vertical edge only at a column boundary where the value changes, and has every vertex with `x` in `0..N+1` and `y` within that Channel's own unit row.

**Validates: Requirements 9.5, 9.13**

### Property 44: Playhead and fault cursor column positions

*For all* Selected_Cycles and column widths, `playheadX` equals `selectedCycle * columnWidth`; for all Active_Timelines containing at least one Violating_Cycle, `faultCursorX` is positioned at the column of the first such Cycle regardless of the Selected_Cycle.

**Validates: Requirements 9.9, 9.10**

### Property 45: Column width fits the plot for every timeline length up to 15

*For all* N in `0..15`, `columnWidthFor(N + 1, plotWidth)` times `(N + 1)` is at most `plotWidth`.

**Validates: Requirements 9.15**

### Property 46: Timeline bounds invariant

*For all* `TimelineState` values and command sequences, `applyTimelineCommand` always returns a state whose `selectedCycle` is an integer between 0 and `length` inclusive.

**Validates: Requirements 10.2**

### Property 47: Step round-trip

*For all* `TimelineState` values with `selectedCycle < length`, applying `STEP_FORWARD` then `STEP_BACK` restores the original `selectedCycle`.

**Validates: Requirements 10.17**

### Property 48: Discrete command semantics

*For all* `TimelineState` values: `STEP_FORWARD` below `length` increments `selectedCycle` by 1 and clears `playing`; `STEP_BACK` above 0 decrements it and clears `playing`; `STEP_FORWARD` at `length` or `STEP_BACK` at 0 is a no-op; `PLAY` below `length` sets `playing`; `PLAY` at `length` with `length > 0` sets `selectedCycle` to 0 and sets `playing`; `PAUSE` clears `playing`; and when `length === 0`, `STEP_FORWARD`, `STEP_BACK`, `PLAY`, and `SCRUB` to any value all leave `selectedCycle` at 0.

**Validates: Requirements 10.3, 10.4, 10.5, 10.6, 10.7, 10.10, 10.15**

### Property 49: Tick advances deterministically and stops at the end

*For all* `TimelineState` values with `playing === true` and sequences of `TICK` deltas, `selectedCycle` advances by `floor((accumulatedMs + deltaMs) / 250)` cycles clamped at `length`, carrying any remainder forward across ticks, and clears `playing` and discards the remaining accumulated time the moment `selectedCycle` reaches `length`.

**Validates: Requirements 10.8, 10.9**

### Property 50: Click-to-scrub coordinate formula

*For all* `x`, `plotLeft`, positive `columnWidth`, and `length`, `scrubColumnFromX` returns `floor((x - plotLeft) / columnWidth)` clamped to `0..length`.

**Validates: Requirements 10.11**

### Property 51: Timeline replacement resets cycle and playing

*For all* `TimelineState` values and lengths (including a length equal to the current one), applying `REPLACE` sets `selectedCycle` to 0 and `playing` to `false`.

**Validates: Requirements 10.16**

### Property 52: `decideAudioCue` correctness

*For all* `(previousCycle, nextCycle, violatingAtNext, muted)` tuples: it returns `NONE` whenever `muted` is `true` or `previousCycle === nextCycle`; otherwise it returns `ALARM` when `violatingAtNext` is `true` and `RELAY_CLICK` when it is `false`. `muteLabel` returns "Sound: OFF" when muted and "Sound: ON" when not.

**Validates: Requirements 16.2, 16.5, 16.6, 16.7**

### Property 53: Audio cue synthesis parameter bounds

*For all* calls to `playCue('RELAY_CLICK')` against a fake Web Audio graph, the scheduled oscillator stops within 40 ms of starting and the gain never exceeds 0.1; for all calls to `playCue('ALARM')`, it stops within 600 ms, its oscillator frequency is between 80 and 240 Hz, and the gain never exceeds 0.15.

**Validates: Requirements 16.8, 16.9**

### Property 54: Export enablement and receipt shape

*For all* `SessionState` values without a stored result for the active preset/variant, the Export_Buttons are disabled; for all stored results, Presets, Variants, and optional `FuzzTelemetry`/`ProofDelta`, `buildExportedReceipt` returns an `ExportedReceipt` containing the required core fields (Requirement 17.4) and additionally the `fuzz` fields exactly when a finished `FuzzTelemetry` is supplied, and the `proofDelta` fields exactly when a `ProofDelta` is supplied.

**Validates: Requirements 17.2, 17.3, 17.4, 17.5, 17.6**

### Property 55: JSON formatting is exact

*For all* `ExportedReceipt` values, `formatReceiptJson` produces text using a fixed key order, 2-space indentation, and a single trailing newline.

**Validates: Requirements 17.7**

### Property 56: Markdown structure is present

*For all* `ExportedReceipt` values, `formatReceiptMarkdown` produces text containing a top-level heading naming the preset and Variant, a field table, a counterexample table with one row per Cycle and one column per input tag, and a paragraph with the Blame_Report summary.

**Validates: Requirements 17.8**

### Property 57: Receipt round-trip

*For all* valid `ExportedReceipt` values, `parseReceiptJson(formatReceiptJson(receipt))` returns `{ ok: true, receipt }` with a receipt deep-equal to the original.

**Validates: Requirements 17.10**

### Property 58: Receipt parsing never throws on malformed input

*For all* strings that are not valid JSON, or are valid JSON missing a required field, or have a field of the wrong type, `parseReceiptJson` returns `{ ok: false, error }` naming the first invalid field and throws no exception.

**Validates: Requirements 17.11**

### Property 59: Receipt formatting is deterministic and timestamp-free

*For all* `ExportedReceipt` values, formatting twice produces identical `Receipt_JSON` and identical `Receipt_Markdown` strings, and no formatted output contains a value that was not present in the input receipt.

**Validates: Requirements 17.12**

### Property 60: Receipt file naming

*For all* preset ids, Variants, and 64-character digests, `receiptFileBaseName` returns `` `rungscope-receipt-<presetId>-<variant>-<first 12 digest characters>` `` with `<variant>` lowercased.

**Validates: Requirements 17.13**

### Property 61: End-to-end receipt determinism

*For all* bounded sequences of `SELECT_PRESET`, `TOGGLE_FIX`, and `RUN_VERIFY` commands applied to two fresh `SessionController`s in parallel, the `ExportedReceipt` built from each at the end of the sequence are deep-equal except for `elapsedMs` (and any nested fuzz `elapsedMs`, when the sequence includes fuzzing with a fixed fake Clock).

**Validates: Requirements 18.7**

## Error Handling

- **Missing `#app` (1.8):** `main.ts` throws `new Error('RungScope: could not find the "#app" element in the document.')` before constructing any controller. No partial UI is mounted.
- **Canvas 2D context unavailable (1.9):** `Ladder_Renderer`/`CRT_Renderer` each check `canvas.getContext('2d')` for `null` independently and, on failure, render a plain text node ("Ladder diagram unavailable: no 2D canvas context" / "Oscilloscope unavailable: no 2D canvas context") into that panel only; `app.ts` wraps each panel's mount call so one panel's failure cannot stop the others from mounting.
- **BFS validation failure (4.6):** `applySessionCommand` for `RUN_VERIFY` matches on `BfsResult.ok`; on `false` it sets `lastVerifyError` from the `errors` array and returns the state otherwise unchanged (same object reference for `activeTimeline` and `results`, so no spurious re-render).
- **BFS throwing (4.7):** `RUN_VERIFY` wraps the `verifyProgramBFS` call in `try/catch`; a caught error's `message` is stored in `lastVerifyError` with `kind: 'THROWN'`, and state is otherwise unchanged. This path is exercised in tests only by temporarily substituting out-of-range bounds through a test-only seam, since `DEFAULT_BOUNDS` never throws.
- **Fuzz Worker construction failure (14.9):** `FuzzClient`'s constructor wraps `new Worker(...)` in `try/catch`; on failure, `supported` is `false`, `app.ts` disables the Fuzz_Button and shows "Fuzzing unavailable: module Web Workers are not supported" in the Fuzz_Telemetry_Readout, and no code path in `src/ui/` ever calls `fuzzProgram` directly.
- **Fuzz Worker runtime failure (14.8):** both a `failure` protocol message and the Worker's native `error` event are routed to the same `onFailure` handler, which dispatches `FUZZ_FAILURE`.
- **`FuzzErrorResult` (14.10):** treated as a normal `result` message; `applySessionCommand` inspects `result.ok` and, when `false`, stores `result.errors` on `fuzzTelemetry.validationErrors` instead of the success fields, leaving `status` at `ERROR`.
- **No `AudioContext` constructor (16.11):** `AudioEngine.available` is computed once at construction by checking `typeof AudioContext === 'function'` (or the vendor-prefixed equivalent) through the injectable `contextFactory`; `app.ts` disables the Mute_Toggle and sets its `title` to "Audio unavailable" when `false`.
- **Malformed receipt JSON (17.11):** `parseReceiptJson` never calls the ambient `JSON.parse` without a `try/catch`; a parse failure, a missing required key, or a field whose `typeof` doesn't match the schema each produce a distinct, specific error string naming the field, and the function always returns a result object rather than throwing.
- **Stale Worker responses (14.5):** handled as a no-op state transition rather than an error — `applySessionCommand` simply returns the input state unchanged when the command's `requestId` is not current.

## Testing Strategy

**Pure-core property tests (`fast-check`, >=100 runs each, tagged `Feature: instrument-ui, Property N: <text>`):**
Every property above gets exactly one `fast-check` test in the mirrored suite: `tests/ui/session.test.ts`, `tests/ui/timeline.test.ts`, `tests/ui/ladderLayout.test.ts`, `tests/ui/plainEnglish.test.ts`, `tests/ui/plantMapping.test.ts`, `tests/ui/receiptFormatter.test.ts`, `tests/ui/audioCue.test.ts`, `tests/ui/proofDelta.test.ts`, `tests/crt/waveformLayout.test.ts`, and `tests/ui/ladderRenderer.test.ts`/`tests/crt/renderer.test.ts` (for the exported pure color/coordinate helpers only). New arbitraries (`sessionCommandArbitrary`, `timelineCommandArbitrary`, `exportedReceiptArbitrary`, `plcStateArbitrary` reuse) are added to `tests/arbitraries.ts` alongside the existing `validProgramArbitrary`, so UI property tests can generate realistic Programs and PLC_States without duplicating the engine's own generators. Properties 33 and 45 (Ladder_Layout contact order; Waveform fit over N=0..15) are generated against the three real Preset Programs plus `validProgramArbitrary()`-generated Programs, matching Requirement 19.4's "real `RungTraceEntry` values" requirement.

**Unit and example-based tests (DOM, via `jsdom`, or plain assertions):**
- Fixed startup scenarios: Requirements 1.1, 1.2, 16.1.
- Fixed-text/config checks: Requirements 1.5, 1.6, 2.1, 2.6, 2.7, 5.2, 9.3, 9.7, 9.8, 12.4, 13.7, 14.1, 14.3, 17.1.
- Induced-failure edge cases: Requirements 1.8, 1.9, 4.7, 7.2, 9.15 (boundary N), 10.5, 14.9, 16.11.
- DOM interaction wiring: Requirements 8.4 (hover trigger)/8.5, 9.2, 10.12, 10.13, 10.14, 12.7, 16.3, 17.14.
- Fake-Worker-based `Fuzz_Client` tests: Requirements 14.6, 19.9 (request posting, stale-response discarding re-verified at the client layer, cancellation, `failure` responses, unsupported-worker case).
- End-to-end per-preset Session_Controller scenarios (Requirement 19.8): for each of the three Presets, drive `RUN_VERIFY` on `FAULTY`, then `TOGGLE_FIX`, and assert a faulty `VIOLATION`, a fixed Verdict other than `VIOLATION`, and a replay that holds in all cycles — this is the same shape as Property 13 but pinned to the three real Presets as regression examples.

**Static guard tests:**
- `tests/ui/purity.test.ts` extends the `tests/purity.test.ts` technique (comment/string-aware lexing, import-specifier checks) to `src/ui/session.ts`, `timeline.ts`, `ladderLayout.ts`, `plainEnglish.ts`, `plantMapping.ts`, `receiptFormatter.ts`, `audioCue.ts`, `proofDelta.ts`, and `src/crt/waveformLayout.ts`, asserting Requirement 18.3 (no DOM identifiers), plus a scan of all of `src/main.ts`, `src/ui/`, `src/crt/`, and `src/workers/` asserting Requirements 14.2, 14.11 (`fuzzProgram` import sites), 18.2 (Engine_API imported only via the three index modules), 18.4 (no `Math.random`/`Date.now`), 18.5 (no `fetch`/`XMLHttpRequest`/`WebSocket`/`EventSource`/`sendBeacon`), and 18.6 (no `any`/`as any`/`@ts-ignore`/`@ts-nocheck`). This satisfies Requirement 19.10.
- `tests/purity.test.ts` itself is run unmodified as part of the full suite (Requirement 18.8).
- `tsc --noEmit` and `vite build` are run as part of `npm run build` (Requirements 19.12, 19.13); a small test asserts the built output includes a separate chunk file whose contents reference the fuzz worker entry, to catch a regression to inline/classic worker construction.

**Performance and regression budgets:**
- The full suite (`vitest run`) must pass all 173 existing tests plus the new ones (Requirement 19.11); new UI/CRT/worker tests are added to the `unit` project group in `vitest.config.ts` (not `perf`), and are budgeted to add less than 5 seconds to that group's run time (Requirement 19.14) by keeping DOM-touching tests to a minimal `jsdom` footprint and reserving `fast-check`'s 100+ run default for the pure-core properties, which run with no DOM at all.
