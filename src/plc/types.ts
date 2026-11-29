/**
 * Ladder-logic AST, PLC state, and scan-trace types for the RungScope PLC engine.
 *
 * Pure TypeScript: no DOM types, no runtime code. Every field is readonly so that
 * Programs, PLC_States, and Rung_Trace_Snapshots are treated as immutable values.
 *
 * Requirements: 1.1, 1.2, 14.4, 14.5
 */

// ---------------------------------------------------------------------------
// Primitive types
// ---------------------------------------------------------------------------

/** A single boolean bit value. */
export type Bit = 0 | 1;

/** XIC: TRUE when the referenced bit is 1. XIO: TRUE when the referenced bit is 0. */
export type ContactKind = 'XIC' | 'XIO';

/** Timer status bits that a Contact may examine. */
export type TimerStatusBit = 'EN' | 'TT' | 'DN';

// ---------------------------------------------------------------------------
// Ladder AST
// ---------------------------------------------------------------------------

/** A reference to an input tag, a bit tag, or a Timer status bit (Req 1.2). */
export type TagRef =
  | { readonly sort: 'tag'; readonly name: string }
  | { readonly sort: 'timer'; readonly name: string; readonly status: TimerStatusBit };

/** An XIC or XIO contact instruction. */
export interface Contact {
  readonly kind: ContactKind;
  readonly ref: TagRef;
}

/** One element of a series path: either a single Contact or a parallel Branch. */
export type ContactElement =
  | { readonly type: 'contact'; readonly contact: Contact }
  | { readonly type: 'branch'; readonly branch: Branch };

/** Elements in series (logical AND). An empty path evaluates TRUE. */
export interface SeriesPath {
  readonly elements: readonly ContactElement[];
}

/** Parallel series paths (logical OR). */
export interface Branch {
  readonly paths: readonly SeriesPath[];
}

/** The left-hand side of a Rung. An empty `path.elements` yields a TRUE Rung_Condition. */
export interface ContactNetwork {
  readonly path: SeriesPath;
}

/** Coil instructions writing a bit tag. */
export type CoilOp = 'OTE' | 'OTL' | 'OTU';

/** All Output_Instruction opcodes. */
export type OutputOp = CoilOp | 'TON';

/** Right-hand side instruction of a Rung. Coils target a bit tag; TON targets a Timer. */
export type OutputInstruction =
  | { readonly op: CoilOp; readonly target: string }
  | { readonly op: 'TON'; readonly timer: string };

/** One ladder line. Its rung index is its zero-based position in `Program.rungs`. */
export interface Rung {
  readonly id: string;
  readonly network: ContactNetwork;
  readonly outputs: readonly OutputInstruction[];
}

/** A Timer declaration. `preset` must be a positive integer (validated separately). */
export interface TimerDecl {
  readonly name: string;
  readonly preset: number;
}

/** A complete ladder Program: tag declarations plus ordered Rungs. */
export interface Program {
  readonly inputs: readonly string[];
  readonly bits: readonly string[];
  readonly timers: readonly TimerDecl[];
  readonly rungs: readonly Rung[];
}

// ---------------------------------------------------------------------------
// PLC state
// ---------------------------------------------------------------------------

/** Runtime state of a Timer. Invariant: 0 <= acc <= preset. */
export interface TimerState {
  readonly EN: Bit;
  readonly TT: Bit;
  readonly DN: Bit;
  readonly acc: number;
  readonly preset: number;
}

/** Immutable PLC_State: input image, bit tags, timers, and scan counter. */
export interface PlcState {
  readonly inputImage: Readonly<Record<string, Bit>>;
  readonly bits: Readonly<Record<string, Bit>>;
  readonly timers: Readonly<Record<string, TimerState>>;
  readonly scan: number;
}

/** An assignment of a Bit to every declared input tag for one Scan_Cycle. */
export type InputVector = Readonly<Record<string, Bit>>;

// ---------------------------------------------------------------------------
// Rung_Trace_Snapshot telemetry
// ---------------------------------------------------------------------------

/** Per-contact telemetry: referenced bit value and resulting energization. */
export interface ContactTrace {
  readonly kind: ContactKind;
  readonly ref: TagRef;
  readonly bitValue: Bit;
  readonly energized: boolean;
}

/** Coil target value before or after an OTE/OTL/OTU. */
export interface BitSnapshot {
  readonly bit: Bit;
}

/** Timer fields before or after a TON. */
export interface TimerSnapshot {
  readonly EN: Bit;
  readonly TT: Bit;
  readonly DN: Bit;
  readonly acc: number;
}

/** `{ bit }` for coils, or `{ EN, TT, DN, acc }` for TON. */
export type OutputSnapshot = BitSnapshot | TimerSnapshot;

/** Per-output telemetry. Coil entries carry BitSnapshots; TON entries carry TimerSnapshots. */
export type OutputTrace =
  | {
      readonly op: CoilOp;
      readonly target: string;
      readonly before: BitSnapshot;
      readonly after: BitSnapshot;
    }
  | {
      readonly op: 'TON';
      readonly target: string;
      readonly before: TimerSnapshot;
      readonly after: TimerSnapshot;
    };

/** Telemetry for one Rung within a Scan_Cycle. */
export interface RungTraceEntry {
  readonly index: number;
  readonly id: string;
  readonly condition: boolean;
  readonly contacts: readonly ContactTrace[];
  readonly outputs: readonly OutputTrace[];
}

/** Telemetry for one Scan_Cycle: one entry per Rung in ascending rung index order. */
export interface RungTraceSnapshot {
  /** Scan counter of the resulting `nextState`. */
  readonly scan: number;
  readonly rungs: readonly RungTraceEntry[];
}

/** Return value of `stepScanCycle`. */
export interface ScanResult {
  readonly nextState: PlcState;
  readonly snapshot: RungTraceSnapshot;
  readonly digest: string;
}
