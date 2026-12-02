/**
 * Session_Controller: pure state container for the instrument UI (no DOM, no clocks, no randomness).
 *
 * `applySessionCommand` is a pure `(state, registry, command) -> state` reducer. It never calls
 * `stepScanCycle`; every PLC_State and Rung_Trace_Snapshot the session stores comes from
 * `verifyProgramBFS`, `fuzzProgram` (in a Worker), or `replayTrace` (Requirement 11.9).
 *
 * This module handles `SELECT_PRESET`, `TOGGLE_FIX` (variant flip, fuzz cancellation,
 * timeline replay/restore and Proof_Delta), `RUN_VERIFY` (bounded BFS on the main thread) and the
 * fuzz-protocol commands `BEGIN_FUZZ`, `FUZZ_RESULT`, `FUZZ_FAILURE`, `FUZZ_TICK`; the fuzzer
 * itself runs in a Worker and only its results arrive here. The blame selectors
 * (`selectBlameReadout`, `selectBlameReport`) derive the Blame_Readout from the Active_Timeline
 * source.
 *
 * The display selectors (`bezelText`, `digestBadgeText`, `isFuzzButtonDisabled`,
 * `fuzzTelemetryText`, `isExportDisabled`, `diagnosticSummary`) format session and engine data
 * for the DOM panels without touching the DOM.
 *
 * Requirements: 2.2, 2.3, 2.4, 2.5, 2.8, 2.9, 3.1, 3.2, 3.3, 3.4, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6,
 * 4.7, 4.8, 11.3, 11.4, 11.5, 11.6, 11.7, 11.8, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 13.1, 13.8,
 * 14.4, 14.5, 14.7, 14.8, 14.10, 15.1, 15.2, 15.3, 15.4, 15.5, 15.6, 15.7, 15.9, 17.2
 */

import { circuitDigest, parseIlToCircuit } from "../plc/index";
import type {
  Contact,
  ContactElement,
  Program,
  Rung,
  SeriesPath,
  ValidationError,
} from "../plc/index";
import type { Preset } from "../presets/index";
import {
  analyzeBlame,
  DEFAULT_BOUNDS,
  DEFAULT_FUZZ_MAX_LEN,
  DEFAULT_FUZZ_RUNS,
  defaultClock,
  evaluateInvariant,
  invariantTagRefs,
  renderInvariant,
  replayTrace,
  verifyProgramBFS,
} from "../verifier/index";
import type {
  BfsBounds,
  BlameReport,
  Clock,
  CounterexampleTrace,
  FuzzConfig,
  FuzzErrorResult,
  FuzzResult,
  Invariant,
  Verdict,
  VerificationReceipt,
} from "../verifier/index";
import { PALETTE } from "./palette";
import { computeProofDelta } from "./proofDelta";
import type { ProofDelta } from "./proofDelta";

export type Variant = "FAULTY" | "FIXED";
export type TimelineSource = "NONE" | "BFS" | "FUZZ" | "FIXED_REPLAY" | "FMEA";
export type FuzzStatus =
  "IDLE" | "RUNNING" | "VIOLATION_FOUND" | "NO_VIOLATION_FOUND" | "ERROR";

export interface ActiveTimeline {
  readonly source: TimelineSource;
  readonly variant: Variant;
  /** Length N; an empty array means N = 0. */
  readonly steps: CounterexampleTrace;
  /** `FMEA` only: the faulted Program the steps were produced from, shown instead of the active one. */
  readonly program?: Program;
  /** `FMEA` only: the "input stuck-at-v" label shown with the scrubber. */
  readonly label?: string;
}

/**
 * Contacts bypassed by the live editor, keyed by rung id. Each set holds canonical contact
 * ordinals: the left-to-right, depth-first position within the rung of `ActiveCircuit.shadow`.
 */
export type BypassMap = ReadonlyMap<string, ReadonlySet<number>>;

/**
 * The working Circuit once the user has edited, applied IL, or loaded a share link.
 * `shadow` keeps bypassed contacts in place (so they can be drawn as ghosts and restored);
 * `program` is `shadow` with those contacts removed and is what every verifier and panel uses.
 */
export interface ActiveCircuit {
  readonly program: Program;
  readonly shadow: Program;
  readonly bypassed: BypassMap;
  readonly invariant: Invariant;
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
  readonly source: "BFS" | "FUZZ";
}

export interface VerifyError {
  readonly kind: "VALIDATION" | "THROWN";
  readonly message: string;
  readonly errors?: readonly ValidationError[];
}

export interface SessionState {
  readonly presetIndex: number;
  readonly variant: Variant;
  readonly activeTimeline: ActiveTimeline;
  /** Keyed by `${presetId}:${variant}` (Requirement 4.8). */
  readonly results: ReadonlyMap<string, StoredVerificationResult>;
  /** Keyed by presetId; independent of Variant (Requirement 11.8). */
  readonly lastFaultyFindings: ReadonlyMap<string, LastFaultyFinding>;
  readonly fuzzTelemetry: FuzzTelemetry;
  readonly proofDelta?: ProofDelta;
  readonly lastVerifyError?: VerifyError;
  /** Present exactly while the displayed Circuit differs from the Preset's (badge: MODIFIED). */
  readonly activeCircuit?: ActiveCircuit;
}

/** The only fuzz seed the instrument uses (Requirement 14.4). */
export const FUZZ_SEED = 42;

export type SessionCommand =
  | { readonly type: "SELECT_PRESET"; readonly presetId: string }
  | { readonly type: "TOGGLE_FIX" }
  | { readonly type: "RUN_VERIFY" }
  | {
      readonly type: "BEGIN_FUZZ";
      readonly requestId: string;
      readonly nowMs: number;
    }
  | {
      readonly type: "FUZZ_RESULT";
      readonly requestId: string;
      readonly result: FuzzResult | FuzzErrorResult;
      readonly nowMs: number;
    }
  | {
      readonly type: "FUZZ_FAILURE";
      readonly requestId: string;
      readonly message: string;
    }
  | { readonly type: "FUZZ_TICK"; readonly nowMs: number }
  /** Cycles XIC -> XIO -> BYPASS -> XIC; a bypassed (ghost) contact returns as XIC. */
  | {
      readonly type: "CYCLE_CONTACT";
      readonly rungId: string;
      /** Canonical ordinal within the rung (see `BypassMap`). */
      readonly contactOrdinal: number;
    }
  | {
      readonly type: "MOVE_RUNG";
      readonly rungId: string;
      readonly direction: "UP" | "DOWN";
    }
  | { readonly type: "APPLY_IL"; readonly text: string }
  | { readonly type: "RESET_EDITS" }
  | {
      readonly type: "LOAD_CIRCUIT";
      readonly program: Program;
      readonly invariant: Invariant;
      /** Optional `presetId` from the share link; without it the Preset is inferred. */
      readonly presetId?: string;
    }
  | { readonly type: "SHARE_LINK_ERROR"; readonly message: string }
  | {
      readonly type: "LOAD_FMEA_TRACE";
      readonly trace: CounterexampleTrace;
      readonly program: Program;
      readonly label: string;
    };

/**
 * The payload of a fuzz request: what `fuzzProgram` is called with inside the Worker.
 *
 * Defined locally because the Fuzz_Protocol module (`src/workers/protocol.ts`, task 23) does not
 * exist yet and this module must not import worker or DOM code. That module's
 * `FuzzRequestMessage` is this shape plus `type: 'request'` and `requestId`, so it can be
 * built by spreading `buildFuzzRequest`'s result.
 */
export interface FuzzRequestPayload {
  readonly program: Program;
  readonly invariant: Invariant;
  readonly config: FuzzConfig;
}

/**
 * Optional seam for `applySessionCommand`. `bounds` replaces `DEFAULT_BOUNDS` for `RUN_VERIFY`;
 * the app never passes it. Tests use it to force `verifyProgramBFS` to throw (a `RangeError` for
 * invalid bounds) so the thrown-error path (Requirement 4.7) can be exercised.
 */
export interface SessionCommandOptions {
  readonly bounds?: Partial<BfsBounds>;
}

/** Key of `SessionState.results` (Requirement 4.8). */
export function resultKey(presetId: string, variant: Variant): string {
  return `${presetId}:${variant}`;
}

/** The Program every panel shows: the edited Circuit if any, else the Preset's Variant. */
export function activeProgram(state: SessionState, preset: Preset): Program {
  if (state.activeCircuit !== undefined) return state.activeCircuit.program;
  return state.variant === "FIXED" ? preset.fixed : preset.faulty;
}

export function activeInvariant(state: SessionState, preset: Preset): Invariant {
  return state.activeCircuit?.invariant ?? preset.invariant;
}

/** "MODIFIED" while an edited Circuit is active, else the Preset title. */
export function presetBadgeText(state: SessionState, preset: Preset): string {
  return state.activeCircuit === undefined ? preset.meta.title : "MODIFIED";
}

/** Key of the stored result for the displayed Circuit (edits get their own slot). */
export function activeResultKey(state: SessionState, preset: Preset): string {
  const key = resultKey(preset.meta.id, state.variant);
  return state.activeCircuit === undefined ? key : `${key}:MODIFIED`;
}

function idleFuzzTelemetry(): FuzzTelemetry {
  return {
    status: "IDLE",
    seed: FUZZ_SEED,
    plannedRuns: DEFAULT_FUZZ_RUNS,
    elapsedMs: 0,
  };
}

function emptyTimeline(variant: Variant): ActiveTimeline {
  return { source: "NONE", variant, steps: [] };
}

/**
 * Requirement 1.2: first Preset, `FAULTY`, timeline source `NONE`, no results, fuzzer idle.
 *
 * @throws RangeError if the registry is empty.
 */
export function createInitialSessionState(
  registry: readonly Preset[],
): SessionState {
  if (registry.length === 0) {
    throw new RangeError("Preset registry must contain at least one Preset.");
  }
  return {
    presetIndex: 0,
    variant: "FAULTY",
    activeTimeline: emptyTimeline("FAULTY"),
    results: new Map(),
    lastFaultyFindings: new Map(),
    fuzzTelemetry: idleFuzzTelemetry(),
  };
}

/**
 * Pure command application. Returns the same `state` reference for a command that does not apply
 * (a `SELECT_PRESET` naming an id that is not in the registry).
 *
 * Both commands reset `fuzzTelemetry` to `IDLE` with no `requestId`, which cancels any in-progress
 * run at the logic layer: a later response for the old `requestId` no longer matches and is
 * discarded (Requirements 2.3, 2.8, 14.5, 15.7). `app.ts` additionally terminates the Worker.
 *
 * `results` and `lastFaultyFindings` are never cleared by either command (Requirements 4.8, 11.8).
 * `lastVerifyError` describes the circuit that was displayed, so both commands clear it.
 */
export function applySessionCommand(
  state: SessionState,
  registry: readonly Preset[],
  command: SessionCommand,
  options: SessionCommandOptions = {},
): SessionState {
  switch (command.type) {
    case "SELECT_PRESET": {
      const presetIndex = registry.findIndex(
        (p) => p.meta.id === command.presetId,
      );
      if (presetIndex < 0) return state;
      return {
        presetIndex,
        variant: "FAULTY",
        activeTimeline: emptyTimeline("FAULTY"),
        results: state.results,
        lastFaultyFindings: state.lastFaultyFindings,
        fuzzTelemetry: idleFuzzTelemetry(),
        // proofDelta and lastVerifyError intentionally omitted: cleared (Requirements 2.2, 13.8).
      };
    }
    case "TOGGLE_FIX":
      return applyToggleFix(state, registry);
    case "RUN_VERIFY":
      return applyRunVerify(state, registry, options);
    case "BEGIN_FUZZ":
      return applyBeginFuzz(state, command.requestId, command.nowMs);
    case "FUZZ_RESULT":
      return applyFuzzResult(state, registry, command);
    case "FUZZ_FAILURE":
      return applyFuzzFailure(state, command.requestId, command.message);
    case "FUZZ_TICK":
      return applyFuzzTick(state, command.nowMs);
    case "CYCLE_CONTACT":
      return applyCycleContact(state, registry, command, options);
    case "MOVE_RUNG":
      return applyMoveRung(state, registry, command, options);
    case "APPLY_IL":
      return applyIl(state, registry, command.text, options);
    case "RESET_EDITS":
      return applyResetEdits(state, registry, options);
    case "LOAD_CIRCUIT":
      return applyLoadCircuit(state, registry, command, options);
    case "SHARE_LINK_ERROR":
      return {
        ...state,
        lastVerifyError: { kind: "VALIDATION", message: command.message },
      };
    case "LOAD_FMEA_TRACE":
      return {
        ...state,
        fuzzTelemetry: idleFuzzTelemetry(),
        activeTimeline: {
          source: "FMEA",
          variant: state.variant,
          steps: command.trace,
          program: command.program,
          label: command.label,
        },
      };
  }
}

// ---------------------------------------------------------------------------
// Fuzz protocol (Requirements 14.4, 14.5, 14.8, 14.10, 15.2, 15.4, 15.9)
// ---------------------------------------------------------------------------

/**
 * The request the Fuzz_Client posts for the displayed circuit: the Active_Program, the
 * Active_Preset's Invariant, and the fixed config (seed 42, default runs, default max length)
 * (Requirement 14.4). `requestId` is carried by the protocol message, not by the payload, so it
 * does not affect the result.
 *
 * @throws RangeError if the session's preset index is outside the registry.
 */
export function buildFuzzRequest(
  state: SessionState,
  registry: readonly Preset[],
  _requestId: string,
): FuzzRequestPayload {
  const preset = registry[state.presetIndex];
  if (preset === undefined) {
    throw new RangeError(`No Preset at index ${state.presetIndex}.`);
  }
  return {
    program: activeProgram(state, preset),
    invariant: activeInvariant(state, preset),
    config: {
      seed: FUZZ_SEED,
      runs: DEFAULT_FUZZ_RUNS,
      maxLen: DEFAULT_FUZZ_MAX_LEN,
    },
  };
}

/** True when `requestId` names the fuzz run that is currently RUNNING (Requirement 14.5). */
function isCurrentFuzzRun(state: SessionState, requestId: string): boolean {
  return (
    state.fuzzTelemetry.status === "RUNNING" &&
    state.fuzzTelemetry.requestId === requestId
  );
}

/** `BEGIN_FUZZ`: status `RUNNING`, remembering `requestId` and the start reading (Req 14.4, 15.9). */
function applyBeginFuzz(
  state: SessionState,
  requestId: string,
  nowMs: number,
): SessionState {
  return {
    ...state,
    fuzzTelemetry: {
      status: "RUNNING",
      seed: FUZZ_SEED,
      plannedRuns: DEFAULT_FUZZ_RUNS,
      startedAtMs: nowMs,
      elapsedMs: 0,
      requestId,
    },
  };
}

/**
 * `FUZZ_TICK`: refreshes `elapsedMs` of a RUNNING run as `nowMs - startedAtMs` (Requirement 15.9).
 * Any other status is returned unchanged.
 */
function applyFuzzTick(state: SessionState, nowMs: number): SessionState {
  const t = state.fuzzTelemetry;
  if (t.status !== "RUNNING" || t.startedAtMs === undefined) return state;
  return { ...state, fuzzTelemetry: { ...t, elapsedMs: nowMs - t.startedAtMs } };
}

/**
 * `FUZZ_FAILURE`: a RUNNING run with a matching `requestId` becomes `ERROR` carrying the message
 * (Requirement 14.8). `elapsedMs` keeps its last ticked value because the command has no clock
 * reading. A stale `requestId` is a no-op.
 */
function applyFuzzFailure(
  state: SessionState,
  requestId: string,
  message: string,
): SessionState {
  if (!isCurrentFuzzRun(state, requestId)) return state;
  const t = state.fuzzTelemetry;
  return {
    ...state,
    fuzzTelemetry: {
      status: "ERROR",
      seed: t.seed,
      plannedRuns: t.plannedRuns,
      ...(t.startedAtMs === undefined ? {} : { startedAtMs: t.startedAtMs }),
      elapsedMs: t.elapsedMs,
      errorMessage: message,
      requestId,
    },
  };
}

/**
 * `FUZZ_RESULT` (Requirements 11.3, 11.4, 11.8, 14.5, 14.10, 15.2, 15.4, 15.9).
 *
 * A stale `requestId` (not the RUNNING run's) is a no-op. Otherwise `elapsedMs` is
 * `nowMs - startedAtMs` and:
 * - `FuzzErrorResult`: status `ERROR`, `validationErrors` and an `errorMessage` listing each
 *   `code: message`; the timeline is untouched.
 * - `VIOLATION`: status `VIOLATION_FOUND` with `seed`, `runs`, `initialLength`, `shrunkLength`;
 *   the shrunk trace becomes the `FUZZ` timeline of the current Variant. On the `FAULTY` Variant
 *   it also overwrites the remembered finding for the Active_Preset (last write wins); a
 *   violation found on the `FIXED` Variant is not a faulty finding and is not recorded.
 * - `NO_VIOLATION_FOUND`: status `NO_VIOLATION_FOUND` with `seed` and `runs`; the timeline and
 *   findings are untouched.
 */
function applyFuzzResult(
  state: SessionState,
  registry: readonly Preset[],
  command: {
    readonly requestId: string;
    readonly result: FuzzResult | FuzzErrorResult;
    readonly nowMs: number;
  },
): SessionState {
  if (!isCurrentFuzzRun(state, command.requestId)) return state;
  const t = state.fuzzTelemetry;
  const { requestId, result, nowMs } = command;
  const started = t.startedAtMs === undefined ? {} : { startedAtMs: t.startedAtMs };
  const elapsedMs = t.startedAtMs === undefined ? t.elapsedMs : nowMs - t.startedAtMs;
  const common = { seed: t.seed, plannedRuns: t.plannedRuns, ...started, elapsedMs, requestId };

  if (!result.ok) {
    return {
      ...state,
      fuzzTelemetry: {
        ...common,
        status: "ERROR",
        errorMessage: result.errors
          .map((err) => `${err.code}: ${err.message}`)
          .join("\n"),
        validationErrors: result.errors,
      },
    };
  }

  if (result.outcome === "NO_VIOLATION_FOUND") {
    return {
      ...state,
      fuzzTelemetry: {
        ...common,
        status: "NO_VIOLATION_FOUND",
        seed: result.seed,
        runs: result.runs,
      },
    };
  }

  const steps: CounterexampleTrace = result.trace ?? [];
  const fuzzTelemetry: FuzzTelemetry = {
    ...common,
    status: "VIOLATION_FOUND",
    seed: result.seed,
    runs: result.runs,
    ...(result.initialLength === undefined
      ? {}
      : { initialLength: result.initialLength }),
    ...(result.shrunkLength === undefined
      ? {}
      : { shrunkLength: result.shrunkLength }),
  };
  const activeTimeline: ActiveTimeline = {
    source: "FUZZ",
    variant: state.variant,
    steps,
  };

  const preset = registry[state.presetIndex];
  if (
    state.variant !== "FAULTY" ||
    preset === undefined ||
    state.activeCircuit !== undefined
  ) {
    return { ...state, fuzzTelemetry, activeTimeline };
  }
  const lastFaultyFindings = new Map(state.lastFaultyFindings);
  lastFaultyFindings.set(preset.meta.id, { trace: steps, source: "FUZZ" });
  return { ...state, fuzzTelemetry, activeTimeline, lastFaultyFindings };
}

/**
 * `RUN_VERIFY` (Requirements 4.1, 4.4-4.8).
 *
 * On success the result is stored under `${presetId}:${variant}` and `lastVerifyError` is cleared.
 * A `VIOLATION` on the `FAULTY` variant also installs the counterexample as the `BFS` timeline and
 * records it in `lastFaultyFindings` (last write wins). `SAFE` / `BOUNDED_SAFE` results, and any
 * result for the `FIXED` variant, leave `activeTimeline` and `lastFaultyFindings` alone.
 * A validation failure or a thrown error sets only `lastVerifyError`.
 */
function applyRunVerify(
  state: SessionState,
  registry: readonly Preset[],
  options: SessionCommandOptions,
): SessionState {
  const preset = registry[state.presetIndex];
  if (preset === undefined) return state;
  const modified = state.activeCircuit !== undefined;

  const run = runBfs(
    activeProgram(state, preset),
    activeInvariant(state, preset),
    options.bounds ?? DEFAULT_BOUNDS,
  );
  if (!run.ok) return { ...state, lastVerifyError: run.error };
  const { stored, outcomeTrace } = run;

  const results = new Map(state.results);
  results.set(activeResultKey(state, preset), stored);

  const { lastVerifyError: _cleared, ...rest } = state;
  void _cleared;

  const violated = stored.receipt.verdict === "VIOLATION";
  if (modified) {
    // An edited Circuit always replaces the timeline: a stale counterexample must not linger.
    return {
      ...rest,
      results,
      activeTimeline: violated
        ? { source: "BFS", variant: state.variant, steps: outcomeTrace }
        : emptyTimeline(state.variant),
    };
  }
  if (violated && state.variant === "FAULTY") {
    const lastFaultyFindings = new Map(state.lastFaultyFindings);
    lastFaultyFindings.set(preset.meta.id, {
      trace: outcomeTrace,
      source: "BFS",
    });
    return {
      ...rest,
      results,
      lastFaultyFindings,
      activeTimeline: { source: "BFS", variant: "FAULTY", steps: outcomeTrace },
    };
  }
  return { ...rest, results };
}

type BfsRun =
  | {
      readonly ok: true;
      readonly stored: StoredVerificationResult;
      readonly outcomeTrace: CounterexampleTrace;
    }
  | { readonly ok: false; readonly error: VerifyError };

/** One `verifyProgramBFS` call, with validation failures and thrown errors folded into `error`. */
function runBfs(
  program: Program,
  invariant: Invariant,
  bounds: Partial<BfsBounds>,
): BfsRun {
  let outcome: ReturnType<typeof verifyProgramBFS>;
  try {
    outcome = verifyProgramBFS(program, invariant, bounds);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, error: { kind: "THROWN", message } };
  }
  if (!outcome.ok) {
    const message = outcome.errors
      .map((err) => `${err.code}: ${err.message}`)
      .join("\n");
    return {
      ok: false,
      error: { kind: "VALIDATION", message, errors: outcome.errors },
    };
  }
  return {
    ok: true,
    outcomeTrace: outcome.trace,
    stored: {
      receipt: outcome.receipt,
      trace: outcome.trace,
      ...(outcome.blame === undefined ? {} : { blame: outcome.blame }),
    },
  };
}

/**
 * `TOGGLE_FIX` (Requirements 2.4, 2.5, 2.8, 11.5-11.8, 13.1).
 *
 * Always cancels the fuzz run (telemetry back to `IDLE`) and never clears `results` or
 * `lastFaultyFindings`.
 *
 * To `FAULTY`: restores the remembered finding's trace with its original source, else `NONE`.
 * The Proof_Delta is kept (the banner is hidden while `FAULTY`, Requirement 13.7).
 *
 * To `FIXED`: ensures a faulty finding exists (reusing a stored faulty result, else running
 * `verifyProgramBFS` with `DEFAULT_BOUNDS`), replays its inputs against `preset.fixed` as
 * `FIXED_REPLAY`, ensures a stored result for both Variants, and computes the Proof_Delta.
 * If a BFS run reports a validation error or throws, the variant still flips, the timeline is
 * `NONE`, no Proof_Delta is set, and `lastVerifyError` describes the failure.
 */
function applyToggleFix(
  state: SessionState,
  registry: readonly Preset[],
): SessionState {
  const preset = registry[state.presetIndex];
  const variant: Variant = state.variant === "FAULTY" ? "FIXED" : "FAULTY";
  const base = {
    presetIndex: state.presetIndex,
    variant,
    fuzzTelemetry: idleFuzzTelemetry(),
  };
  if (preset === undefined) {
    return {
      ...base,
      activeTimeline: emptyTimeline(variant),
      results: state.results,
      lastFaultyFindings: state.lastFaultyFindings,
    };
  }
  const presetId = preset.meta.id;

  if (variant === "FAULTY") {
    const finding = state.lastFaultyFindings.get(presetId);
    return {
      ...base,
      activeTimeline:
        finding === undefined
          ? emptyTimeline("FAULTY")
          : { source: finding.source, variant: "FAULTY", steps: finding.trace },
      results: state.results,
      lastFaultyFindings: state.lastFaultyFindings,
      ...(state.proofDelta === undefined
        ? {}
        : { proofDelta: state.proofDelta }),
    };
  }

  const results = new Map(state.results);
  const lastFaultyFindings = new Map(state.lastFaultyFindings);
  const failed = (error: VerifyError): SessionState => ({
    ...base,
    activeTimeline: emptyTimeline("FIXED"),
    results,
    lastFaultyFindings,
    lastVerifyError: error,
  });

  const ensureResult = (v: Variant): StoredVerificationResult | VerifyError => {
    const key = resultKey(presetId, v);
    const existing = results.get(key);
    if (existing !== undefined) return existing;
    const run = runBfs(
      v === "FAULTY" ? preset.faulty : preset.fixed,
      preset.invariant,
      DEFAULT_BOUNDS,
    );
    if (!run.ok) return run.error;
    results.set(key, run.stored);
    return run.stored;
  };

  // Requirement 11.6: a faulty finding must exist before the replay; run BFS on the faulty
  // Program only when none is remembered and no faulty result is stored.
  const faultyResult = ensureResult("FAULTY");
  if ("kind" in faultyResult) return failed(faultyResult);
  if (
    faultyResult.receipt.verdict === "VIOLATION" &&
    !lastFaultyFindings.has(presetId)
  ) {
    lastFaultyFindings.set(presetId, {
      trace: faultyResult.trace,
      source: "BFS",
    });
  }

  const finding = lastFaultyFindings.get(presetId);
  let activeTimeline: ActiveTimeline = emptyTimeline("FIXED");
  if (finding !== undefined) {
    try {
      const steps = replayTrace(
        preset.fixed,
        finding.trace.map((step) => step.input),
      );
      activeTimeline = { source: "FIXED_REPLAY", variant: "FIXED", steps };
    } catch (e) {
      return failed({
        kind: "THROWN",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  const fixedResult = ensureResult("FIXED");
  if ("kind" in fixedResult) return { ...failed(fixedResult), activeTimeline };

  return {
    ...base,
    activeTimeline,
    results,
    lastFaultyFindings,
    proofDelta: computeProofDelta(
      faultyResult,
      fixedResult,
      activeTimeline.steps,
      preset.invariant,
    ),
  };
}

// ---------------------------------------------------------------------------
// Live editor, IL apply, and share-link load
//
// Every edit installs a new `activeCircuit`, cancels any fuzz run, drops the Proof_Delta (it
// describes the Preset pair), and re-runs `verifyProgramBFS` exactly as `RUN_VERIFY` does.
// `SELECT_PRESET` and `TOGGLE_FIX` build their state from scratch, so they discard the edit.
// ---------------------------------------------------------------------------

const NO_BYPASS: BypassMap = new Map();

/** Rebuilds a series path, visiting contacts in canonical (left-to-right, depth-first) order. */
function rewriteSeries(
  path: SeriesPath,
  counter: { n: number },
  visit: (contact: Contact, ordinal: number) => Contact | "REMOVE",
): SeriesPath {
  const elements: ContactElement[] = [];
  for (const element of path.elements) {
    if (element.type === "branch") {
      elements.push({
        type: "branch",
        branch: {
          paths: element.branch.paths.map((p) => rewriteSeries(p, counter, visit)),
        },
      });
      continue;
    }
    const ordinal = counter.n;
    counter.n += 1;
    const result = visit(element.contact, ordinal);
    if (result === "REMOVE") continue;
    elements.push(
      result === element.contact ? element : { type: "contact", contact: result },
    );
  }
  return { elements };
}

function rewriteRung(
  rung: Rung,
  visit: (contact: Contact, ordinal: number) => Contact | "REMOVE",
): Rung {
  return {
    ...rung,
    network: { path: rewriteSeries(rung.network.path, { n: 0 }, visit) },
  };
}

/** `shadow` without its bypassed contacts. Returns `shadow` itself when nothing is bypassed. */
function effectiveProgram(shadow: Program, bypassed: BypassMap): Program {
  if (bypassed.size === 0) return shadow;
  return {
    ...shadow,
    rungs: shadow.rungs.map((rung) => {
      const set = bypassed.get(rung.id);
      return set === undefined || set.size === 0
        ? rung
        : rewriteRung(rung, (contact, ordinal) =>
            set.has(ordinal) ? "REMOVE" : contact,
          );
    }),
  };
}

function circuitOf(
  shadow: Program,
  bypassed: BypassMap,
  invariant: Invariant,
): ActiveCircuit {
  return {
    program: effectiveProgram(shadow, bypassed),
    shadow,
    bypassed,
    invariant,
  };
}

/** The editable Circuit: the active one, or the displayed Preset Variant as a starting point. */
function editableCircuit(state: SessionState, preset: Preset): ActiveCircuit {
  return (
    state.activeCircuit ??
    circuitOf(activeProgram(state, preset), NO_BYPASS, preset.invariant)
  );
}

/** Installs `circuit` as the active Circuit and re-verifies it. */
function installAndVerify(
  state: SessionState,
  registry: readonly Preset[],
  circuit: ActiveCircuit,
  options: SessionCommandOptions,
): SessionState {
  const { proofDelta: _delta, lastVerifyError: _error, ...rest } = state;
  void _delta;
  void _error;
  return applyRunVerify(
    {
      ...rest,
      activeCircuit: circuit,
      fuzzTelemetry: idleFuzzTelemetry(),
      activeTimeline: emptyTimeline(state.variant),
    },
    registry,
    options,
  );
}

function applyCycleContact(
  state: SessionState,
  registry: readonly Preset[],
  command: { readonly rungId: string; readonly contactOrdinal: number },
  options: SessionCommandOptions,
): SessionState {
  const preset = registry[state.presetIndex];
  if (preset === undefined) return state;
  const circuit = editableCircuit(state, preset);
  const rung = circuit.shadow.rungs.find((r) => r.id === command.rungId);
  if (rung === undefined) return state;

  const wasBypassed =
    circuit.bypassed.get(command.rungId)?.has(command.contactOrdinal) === true;
  let found = false;
  let becomesBypassed = false;
  const edited = rewriteRung(rung, (contact, ordinal) => {
    if (ordinal !== command.contactOrdinal) return contact;
    found = true;
    if (wasBypassed) return { kind: "XIC", ref: contact.ref };
    if (contact.kind === "XIC") return { kind: "XIO", ref: contact.ref };
    becomesBypassed = true; // XIO -> BYPASS: the shadow keeps the XIO until it is restored
    return contact;
  });
  if (!found) return state;

  const shadow: Program = {
    ...circuit.shadow,
    rungs: circuit.shadow.rungs.map((r) => (r === rung ? edited : r)),
  };
  const set = new Set(circuit.bypassed.get(command.rungId) ?? []);
  if (wasBypassed) set.delete(command.contactOrdinal);
  if (becomesBypassed) set.add(command.contactOrdinal);
  const bypassed = new Map(circuit.bypassed);
  if (set.size === 0) bypassed.delete(command.rungId);
  else bypassed.set(command.rungId, set);

  return installAndVerify(
    state,
    registry,
    circuitOf(shadow, bypassed, circuit.invariant),
    options,
  );
}

function applyMoveRung(
  state: SessionState,
  registry: readonly Preset[],
  command: { readonly rungId: string; readonly direction: "UP" | "DOWN" },
  options: SessionCommandOptions,
): SessionState {
  const preset = registry[state.presetIndex];
  if (preset === undefined) return state;
  const circuit = editableCircuit(state, preset);
  const from = circuit.shadow.rungs.findIndex((r) => r.id === command.rungId);
  const to = command.direction === "UP" ? from - 1 : from + 1;
  const a = circuit.shadow.rungs[from];
  const b = circuit.shadow.rungs[to];
  if (a === undefined || b === undefined) return state;

  const rungs = [...circuit.shadow.rungs];
  rungs[from] = b;
  rungs[to] = a;
  return installAndVerify(
    state,
    registry,
    circuitOf({ ...circuit.shadow, rungs }, circuit.bypassed, circuit.invariant),
    options,
  );
}

function applyIl(
  state: SessionState,
  registry: readonly Preset[],
  text: string,
  options: SessionCommandOptions,
): SessionState {
  const parsed = parseIlToCircuit(text);
  if (!parsed.ok) return state; // The drawer shows the errors; the Circuit stays unchanged.
  return installAndVerify(
    state,
    registry,
    circuitOf(parsed.program, NO_BYPASS, parsed.invariant),
    options,
  );
}

function applyResetEdits(
  state: SessionState,
  registry: readonly Preset[],
  options: SessionCommandOptions,
): SessionState {
  if (state.activeCircuit === undefined) return state;
  const {
    activeCircuit: _circuit,
    proofDelta: _delta,
    lastVerifyError: _error,
    ...rest
  } = state;
  void _circuit;
  void _delta;
  void _error;
  const preset = registry[state.presetIndex];
  const pristine: SessionState = {
    ...rest,
    fuzzTelemetry: idleFuzzTelemetry(),
    activeTimeline: emptyTimeline(state.variant),
  };
  if (preset === undefined) return pristine;

  // Edits only ever write the `:MODIFIED` result slot, so a stored result for the Preset Variant
  // is still the pristine receipt: reuse it (same digest, same elapsedMs) instead of re-running.
  const stored = state.results.get(resultKey(preset.meta.id, state.variant));

  if (state.variant === "FIXED") {
    // Rebuild the FIXED view exactly as `TOGGLE_FIX` does: FIXED_REPLAY timeline and Proof_Delta.
    const rebuilt = applyToggleFix({ ...pristine, variant: "FAULTY" }, registry);
    return rebuilt.variant === "FIXED" ? rebuilt : pristine;
  }

  if (stored === undefined) return applyRunVerify(pristine, registry, options);
  const finding = state.lastFaultyFindings.get(preset.meta.id);
  return finding === undefined
    ? pristine
    : {
        ...pristine,
        activeTimeline: { source: finding.source, variant: "FAULTY", steps: finding.trace },
      };
}

/** Every tag name a Program declares: inputs, bits, and Timer names. */
function declaredTags(program: Program): ReadonlySet<string> {
  return new Set<string>([
    ...program.inputs,
    ...program.bits,
    ...program.timers.map((t) => t.name),
  ]);
}

/**
 * The Preset a loaded Circuit belongs to, for the Preset_Selector, Plant_Mimic, mapping and
 * hazard text. A well-formed `hint` naming a registry Preset wins. Otherwise each Preset is
 * scored from the Circuit, compared lexicographically:
 *   1. the Circuit's Invariant renders the same as the Preset's;
 *   2. how many of the Preset Invariant's tags (e.g. `E_Stop`, `Motor`) the Circuit declares;
 *   3. how many of the Preset's declared tags (both Variants) the Circuit declares.
 * Ties keep `currentIndex` when it is among the best, else the first best in registry order.
 * Returns `currentIndex` when no Preset shares any tag with the Circuit. Pure and deterministic.
 */
export function inferPresetIndex(
  registry: readonly Preset[],
  program: Program,
  invariant: Invariant,
  currentIndex: number,
  hint?: string,
): number {
  if (hint !== undefined) {
    const hinted = registry.findIndex((p) => p.meta.id === hint);
    if (hinted >= 0) return hinted;
  }
  const circuitTags = declaredTags(program);
  const invariantText = renderInvariant(invariant);
  const scoreOf = (preset: Preset): readonly [number, number, number] => {
    const invariantTags = invariantTagRefs(preset.invariant).map((ref) => ref.name);
    const presetTags = new Set<string>([...declaredTags(preset.faulty), ...declaredTags(preset.fixed)]);
    let shared = 0;
    for (const tag of presetTags) if (circuitTags.has(tag)) shared += 1;
    return [
      renderInvariant(preset.invariant) === invariantText ? 1 : 0,
      invariantTags.filter((tag) => circuitTags.has(tag)).length,
      shared,
    ];
  };
  const better = (a: readonly number[], b: readonly number[]): number => {
    for (let i = 0; i < a.length; i += 1) {
      const d = (a[i] ?? 0) - (b[i] ?? 0);
      if (d !== 0) return d;
    }
    return 0;
  };
  const scores = registry.map(scoreOf);
  let best: readonly number[] = [0, 0, 0];
  for (const s of scores) if (better(s, best) > 0) best = s;
  if (better(best, [0, 0, 0]) === 0) return currentIndex;
  const current = scores[currentIndex];
  if (current !== undefined && better(current, best) === 0) return currentIndex;
  return scores.findIndex((s) => better(s, best) === 0);
}

/**
 * `LOAD_CIRCUIT` (share link): a Circuit equal to a Preset Variant selects that Preset and
 * Variant unmodified; anything else becomes an edited Circuit on the Preset named by the link's
 * `presetId`, or inferred from the Circuit (`inferPresetIndex`). Either way it is verified.
 */
function applyLoadCircuit(
  state: SessionState,
  registry: readonly Preset[],
  command: {
    readonly program: Program;
    readonly invariant: Invariant;
    readonly presetId?: string;
  },
  options: SessionCommandOptions,
): SessionState {
  const digest = circuitDigest(command.program);
  const invariantText = renderInvariant(command.invariant);
  for (let presetIndex = 0; presetIndex < registry.length; presetIndex += 1) {
    const preset = registry[presetIndex];
    if (preset === undefined || renderInvariant(preset.invariant) !== invariantText) continue;
    for (const variant of ["FAULTY", "FIXED"] as const) {
      const program = variant === "FIXED" ? preset.fixed : preset.faulty;
      if (circuitDigest(program) !== digest) continue;
      return applyRunVerify(
        {
          presetIndex,
          variant,
          activeTimeline: emptyTimeline(variant),
          results: state.results,
          lastFaultyFindings: state.lastFaultyFindings,
          fuzzTelemetry: idleFuzzTelemetry(),
        },
        registry,
        options,
      );
    }
  }
  const presetIndex = inferPresetIndex(
    registry,
    command.program,
    command.invariant,
    state.presetIndex,
    command.presetId,
  );
  // A different Preset starts like SELECT_PRESET (FAULTY, no delta, no verify error) so nothing
  // from the previous Preset leaks into the loaded Circuit's view.
  const base: SessionState =
    presetIndex === state.presetIndex
      ? state
      : {
          presetIndex,
          variant: "FAULTY",
          activeTimeline: emptyTimeline("FAULTY"),
          results: state.results,
          lastFaultyFindings: state.lastFaultyFindings,
          fuzzTelemetry: idleFuzzTelemetry(),
        };
  return installAndVerify(
    base,
    registry,
    circuitOf(command.program, NO_BYPASS, command.invariant),
    options,
  );
}

// ---------------------------------------------------------------------------
// Blame readout selectors (Requirements 12.1-12.6)
// ---------------------------------------------------------------------------

/** Blame_Readout text while the Active_Timeline source is `NONE` (Requirement 12.4). */
export const NO_VIOLATION_TEXT =
  "No violation recorded. Run Verify (BFS) or Adversarial Fuzz.";

/**
 * Blame_Readout text for a `FIXED_REPLAY` timeline with no Violating_Cycle (Requirement 12.5).
 * `cycleCount` is the timeline length N; `invariantText` comes from `renderInvariant`.
 */
export function replayHoldsText(
  cycleCount: number,
  invariantText: string,
): string {
  return `Invariant holds in all ${cycleCount} cycles of the replayed stimulus: ${invariantText}`;
}

/**
 * What the Blame_Readout shows. `BLAME` carries the Blame_Report unchanged, with `summary` and
 * `lines` copied verbatim from it (Requirements 12.1, 12.6); `INFO` carries a fixed text.
 */
export type BlameReadout =
  | { readonly kind: "INFO"; readonly text: string }
  | {
      readonly kind: "BLAME";
      readonly report: BlameReport;
      readonly summary: string;
      /** One `BlameEntry.sentence` per entry, in `analyzeBlame` order. */
      readonly lines: readonly string[];
    };

function blameReadoutOf(report: BlameReport): BlameReadout {
  return {
    kind: "BLAME",
    report,
    summary: report.summary,
    lines: report.entries.map((entry) => entry.sentence),
  };
}

/**
 * Selects the Blame_Readout for the session's Active_Timeline (Requirements 12.1-12.5).
 *
 * - `NONE`: the fixed informational text.
 * - `BFS`: the `blame` of the stored result for the timeline's preset and Variant (12.2). Should
 *   that result be missing its `blame`, the report is recomputed with `analyzeBlame`, which is
 *   what `verifyProgramBFS` itself produced it with.
 * - `FUZZ`: `analyzeBlame(steps, invariant)` (12.3).
 * - `FIXED_REPLAY`: without a Violating_Cycle, the "holds" text (12.5). With one, the report of
 *   the trace cut at the first Violating_Cycle, so the blame names the scan that broke the
 *   Invariant even if a later scan restores it (12.1).
 *
 * Violating_Cycle detection here only looks at the states of the timeline steps; the initial
 * PLC_State (T=0) is not computed by the session (Requirement 11.9).
 */
export function selectBlameReadout(
  state: SessionState,
  registry: readonly Preset[],
): BlameReadout {
  const timeline = state.activeTimeline;
  const preset = registry[state.presetIndex];
  if (timeline.source === "NONE" || preset === undefined) {
    return { kind: "INFO", text: NO_VIOLATION_TEXT };
  }
  const invariant = activeInvariant(state, preset);

  switch (timeline.source) {
    case "BFS": {
      const stored = state.results.get(activeResultKey(state, preset));
      return blameReadoutOf(
        stored?.blame ?? analyzeBlame(timeline.steps, invariant),
      );
    }
    case "FUZZ":
    case "FMEA":
      return blameReadoutOf(analyzeBlame(timeline.steps, invariant));
    case "FIXED_REPLAY": {
      const firstViolation = timeline.steps.findIndex(
        (step) => !evaluateInvariant(invariant, step.state),
      );
      if (firstViolation < 0) {
        return {
          kind: "INFO",
          text: replayHoldsText(
            timeline.steps.length,
            renderInvariant(invariant),
          ),
        };
      }
      return blameReadoutOf(
        analyzeBlame(timeline.steps.slice(0, firstViolation + 1), invariant),
      );
    }
  }
}

/**
 * The Blame_Report currently displayed, for ladder highlighting (Requirements 7.8, 7.9);
 * `undefined` whenever the readout is informational.
 */
export function selectBlameReport(
  state: SessionState,
  registry: readonly Preset[],
): BlameReport | undefined {
  const readout = selectBlameReadout(state, registry);
  return readout.kind === "BLAME" ? readout.report : undefined;
}

// ---------------------------------------------------------------------------
// Bezel / Digest / Diagnostic / Fuzz-readout / Export selectors
// (Requirements 2.9, 3.1-3.4, 4.2, 4.3, 14.7, 15.1, 15.3, 15.5, 15.6, 17.2)
//
// Pure functions of their arguments: no DOM, no clock. The DOM panels only copy their output
// into `textContent`, `title`, `aria-label`, `disabled`, and `style` values.
// ---------------------------------------------------------------------------

/**
 * Bezel_Bar text (Requirement 2.9): the Active_Preset's `meta.hazard`, followed on a new line by
 * `meta.fix` while the Variant is `FIXED`. The strings are passed through unchanged.
 */
export function bezelText(preset: Preset, variant: Variant): string {
  return variant === "FIXED"
    ? `${preset.meta.hazard}\n${preset.meta.fix}`
    : preset.meta.hazard;
}

/** Number of leading digest characters shown on the Digest_Badge (Requirement 3.1). */
export const DIGEST_BADGE_CHARS = 12;

/** What the Digest_Badge shows for one Active_Program (Requirements 3.1-3.4). */
export interface DigestBadge {
  /** First 12 characters of `circuitDigest(program)` (Requirement 3.1). */
  readonly digestText: string;
  /** The Variant, shown next to the digest (Requirement 3.4). */
  readonly variant: Variant;
  /** `digestText`, a space, then the Variant: the badge's visible text. */
  readonly text: string;
  /** The full 64-character digest, for the `title` attribute (Requirement 3.2). */
  readonly tooltip: string;
  /** The full 64-character digest, for the accessible name (Requirement 3.2). */
  readonly accessibleName: string;
}

/**
 * Digest_Badge content for the Active_Program. Recomputed from the program on every call, so a
 * Preset or Variant change shows the new digest in the same render pass (Requirement 3.3).
 */
export function digestBadgeText(program: Program, variant: Variant): DigestBadge {
  const digest = circuitDigest(program);
  const digestText = digest.slice(0, DIGEST_BADGE_CHARS);
  return {
    digestText,
    variant,
    text: `${digestText} ${variant}`,
    tooltip: digest,
    accessibleName: digest,
  };
}

/** The Fuzz_Button is disabled exactly while a run is in progress (Requirement 14.7). */
export function isFuzzButtonDisabled(status: FuzzStatus): boolean {
  return status === "RUNNING";
}

/** Rounds a millisecond value to at most two decimals; integers print unchanged. */
function formatMs(ms: number): string {
  return `${Number(ms.toFixed(2))} ms`;
}

/**
 * Fuzz_Telemetry_Readout text (Requirements 14.8, 14.10, 15.1, 15.3, 15.5, 15.6).
 *
 * - `IDLE`: "Fuzzer idle" and the configured seed.
 * - `RUNNING`: "FUZZING", the seed, the planned runs, and the elapsed milliseconds.
 * - `VIOLATION_FOUND`: the seed, the runs executed, "shrunk initialLength → shrunkLength cycles"
 *   (omitted when the engine reported neither length), and the elapsed milliseconds.
 * - `NO_VIOLATION_FOUND`: "No violation found", the seed, and the runs executed.
 * - `ERROR`: the stored error message (for a `FuzzErrorResult`, one `code: message` per line).
 *
 * The "Fuzzing unavailable" text for a missing Worker is not a telemetry status; the app shell
 * supplies it (Requirement 14.9).
 */
export function fuzzTelemetryText(telemetry: FuzzTelemetry): string {
  switch (telemetry.status) {
    case "IDLE":
      return `Fuzzer idle, seed ${telemetry.seed}`;
    case "RUNNING":
      return (
        `FUZZING, seed ${telemetry.seed}, ${telemetry.plannedRuns} runs planned, ` +
        formatMs(telemetry.elapsedMs)
      );
    case "VIOLATION_FOUND": {
      const parts = [`seed ${telemetry.seed}`, `${telemetry.runs ?? 0} runs`];
      if (
        telemetry.initialLength !== undefined &&
        telemetry.shrunkLength !== undefined
      ) {
        parts.push(
          `shrunk ${telemetry.initialLength} → ${telemetry.shrunkLength} cycles`,
        );
      }
      parts.push(formatMs(telemetry.elapsedMs));
      return parts.join(", ");
    }
    case "NO_VIOLATION_FOUND":
      return `No violation found, seed ${telemetry.seed}, ${telemetry.runs ?? 0} runs`;
    case "ERROR":
      return telemetry.errorMessage ?? "Fuzz error";
  }
}

/**
 * The Export_Buttons are disabled while no Verification_Result exists for the Active_Preset and
 * Variant (Requirement 17.2). `registry` is needed to turn `presetIndex` into the preset id that
 * keys `results`; an index outside the registry has no result, so the buttons are disabled.
 */
export function isExportDisabled(
  state: SessionState,
  registry: readonly Preset[],
): boolean {
  const preset = registry[state.presetIndex];
  if (preset === undefined) return true;
  return !state.results.has(activeResultKey(state, preset));
}

/** Diagnostic_Strip content for one Verification_Receipt (Requirements 4.2, 4.3). */
export interface DiagnosticSummary {
  readonly verdict: Verdict;
  /** Amber for `BOUNDED_SAFE`, fault red for `VIOLATION`, phosphor green for `SAFE`. */
  readonly color: string;
  /** Present exactly when the receipt is `truncated` (Requirement 4.3). */
  readonly bound?: {
    readonly boundHit: VerificationReceipt["boundHit"];
    readonly maxDepth: number;
    readonly maxStates: number;
  };
  /** One-line rendering: verdict, states, depth, elapsed time, invariant, and any bound. */
  readonly text: string;
}

/**
 * Formats a receipt for the Diagnostic_Strip. Every figure is copied from the receipt; the text
 * names the verdict, `exploredStates`, `depthReached`, `elapsedMs`, and the invariant string,
 * and for a truncated receipt also `boundHit`, `maxDepth`, and `maxStates`.
 */
export function diagnosticSummary(
  receipt: VerificationReceipt,
): DiagnosticSummary {
  // The engine guarantees `truncated` iff `BOUNDED_SAFE`; a truncated receipt is shown as
  // BOUNDED_SAFE in amber regardless (Requirement 4.3).
  const verdict: Verdict = receipt.truncated ? "BOUNDED_SAFE" : receipt.verdict;
  const color =
    verdict === "VIOLATION"
      ? PALETTE.fault
      : verdict === "BOUNDED_SAFE"
        ? PALETTE.warning
        : PALETTE.phosphor;
  const parts = [
    verdict,
    `${receipt.exploredStates} states`,
    `depth ${receipt.depthReached}`,
    formatMs(receipt.elapsedMs),
    receipt.invariant,
  ];
  if (!receipt.truncated) {
    return { verdict, color, text: parts.join(" | ") };
  }
  const bound = {
    boundHit: receipt.boundHit,
    maxDepth: receipt.maxDepth,
    maxStates: receipt.maxStates,
  };
  parts.push(
    `bound hit: ${bound.boundHit} (maxDepth ${bound.maxDepth}, maxStates ${bound.maxStates})`,
  );
  return { verdict, color, bound, text: parts.join(" | ") };
}

// ---------------------------------------------------------------------------
// SessionController: thin stateful wrapper (Requirement 19.1)
// ---------------------------------------------------------------------------

/**
 * A fuzz request as the Fuzz_Protocol carries it (`FuzzRequestMessage` in
 * `src/workers/protocol.ts`, task 23): `buildFuzzRequest`'s payload plus `type` and `requestId`.
 * Declared locally so this module imports no worker or DOM code.
 */
export interface FuzzRequestEnvelope extends FuzzRequestPayload {
  readonly type: "request";
  readonly requestId: string;
}

/** Callbacks a `FuzzPort` invokes with the response for a request it was given. */
export interface FuzzPortHandlers {
  readonly onStarted?: (requestId: string) => void;
  readonly onResult: (
    requestId: string,
    result: FuzzResult | FuzzErrorResult,
  ) => void;
  readonly onFailure: (requestId: string, message: string) => void;
}

/**
 * The slice of `Fuzz_Client` the controller needs. `FuzzClient` (task 25) satisfies it
 * structurally, and tests pass a fake. Stale responses are filtered by the port (Requirement
 * 14.5) and again by `applySessionCommand`.
 */
export interface FuzzPort {
  post(request: FuzzRequestEnvelope, handlers: FuzzPortHandlers): void;
  cancel(): void;
}

export interface SessionControllerOptions {
  /** Time source for `BEGIN_FUZZ` / `FUZZ_RESULT` / `FUZZ_TICK` readings. Defaults to `defaultClock`. */
  readonly clock?: Clock;
  /** Where `requestFuzz` posts to. Without a port `requestFuzz` does nothing. */
  readonly fuzzPort?: FuzzPort;
}

/**
 * Holds the current `SessionState` and notifies subscribers. Every state change goes through
 * `applySessionCommand`, so `dispatch(c)` leaves `getState()` deep-equal to calling the reducer
 * directly. Holds no DOM reference and reads time only through the injected `Clock`.
 *
 * Requests are numbered `fuzz-1`, `fuzz-2`, ... so a given command sequence is reproducible.
 */
export class SessionController {
  private state: SessionState;
  private readonly listeners = new Set<(state: SessionState) => void>();
  private readonly clock: Clock;
  private readonly fuzzPort: FuzzPort | undefined;
  private fuzzRequestCount = 0;

  constructor(
    private readonly registry: readonly Preset[],
    options: SessionControllerOptions = {},
  ) {
    this.state = createInitialSessionState(registry);
    this.clock = options.clock ?? defaultClock;
    this.fuzzPort = options.fuzzPort;
  }

  getState(): SessionState {
    return this.state;
  }

  /** Registers `listener` (called after every `dispatch`); the returned function removes it. */
  subscribe(listener: (state: SessionState) => void): () => void {
    // Wrap so that subscribing the same function twice yields two independent subscriptions.
    const entry = (state: SessionState): void => listener(state);
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  /**
   * Applies `command` and then notifies every subscriber, in subscription order, with the new
   * state (also when the command was a no-op). Selecting a preset or toggling the fix while a
   * fuzz run is RUNNING also cancels the port (Requirement 14.6).
   */
  dispatch(command: SessionCommand): void {
    const wasRunning = this.state.fuzzTelemetry.status === "RUNNING";
    this.state = applySessionCommand(this.state, this.registry, command);
    if (
      wasRunning &&
      this.state.fuzzTelemetry.status !== "RUNNING" &&
      (command.type === "SELECT_PRESET" || command.type === "TOGGLE_FIX")
    ) {
      this.fuzzPort?.cancel();
    }
    this.notify();
  }

  buildFuzzRequest(requestId: string): FuzzRequestPayload {
    return buildFuzzRequest(this.state, this.registry, requestId);
  }

  /**
   * Starts a fuzz run for the displayed circuit and returns its request id. Returns `undefined`,
   * changing nothing, when there is no port or a run is already in progress (Requirement 14.7).
   * A port that throws while posting turns the run into an `ERROR` (Requirement 14.8).
   */
  requestFuzz(): string | undefined {
    const port = this.fuzzPort;
    if (port === undefined || isFuzzButtonDisabled(this.state.fuzzTelemetry.status)) {
      return undefined;
    }
    this.fuzzRequestCount += 1;
    const requestId = `fuzz-${this.fuzzRequestCount}`;
    this.dispatch({ type: "BEGIN_FUZZ", requestId, nowMs: this.clock.now() });
    try {
      port.post(
        { type: "request", requestId, ...this.buildFuzzRequest(requestId) },
        {
          onResult: (id, result) =>
            this.dispatch({
              type: "FUZZ_RESULT",
              requestId: id,
              result,
              nowMs: this.clock.now(),
            }),
          onFailure: (id, message) =>
            this.dispatch({ type: "FUZZ_FAILURE", requestId: id, message }),
        },
      );
    } catch (e) {
      this.dispatch({
        type: "FUZZ_FAILURE",
        requestId,
        message: e instanceof Error ? e.message : String(e),
      });
    }
    return requestId;
  }

  /** Refreshes the elapsed time of a RUNNING fuzz run from the Clock; otherwise does nothing. */
  tick(): void {
    if (this.state.fuzzTelemetry.status !== "RUNNING") return;
    this.dispatch({ type: "FUZZ_TICK", nowMs: this.clock.now() });
  }

  private notify(): void {
    const state = this.state;
    let failure: { readonly error: unknown } | undefined;
    for (const listener of [...this.listeners]) {
      try {
        listener(state);
      } catch (error) {
        failure ??= { error };
      }
    }
    // Every listener has been called; surface the first failure to the dispatcher.
    if (failure !== undefined) throw failure.error;
  }
}
