/**
 * Public API of the ladder-logic engine (pure TypeScript, no DOM).
 *
 * Exported: IL text codec; AST, state, and trace types; program validation; initial state and Input_Vector
 * helpers; the reference evaluator `stepScanCycle`; canonical serialization and Circuit_Digest;
 * SHA-256 with its UTF-8 encoder.
 *
 * Internal (not re-exported): the compiled kernel (`kernel.ts`) and its bit-sliced successor
 * batch (`batch.ts`), which are the verifier's hot path and whose slot layout is an
 * implementation detail; the per-Program cache accessors `getValidation` / `getCanonical`; and
 * `sortedInputTags`. Import those from their modules directly when needed inside the engine.
 *
 * Requirements: 14.1, 14.4
 */

export type {
  Bit,
  BitSnapshot,
  Branch,
  CoilOp,
  Contact,
  ContactElement,
  ContactKind,
  ContactNetwork,
  ContactTrace,
  InputVector,
  OutputInstruction,
  OutputOp,
  OutputSnapshot,
  OutputTrace,
  PlcState,
  Program,
  Rung,
  RungTraceEntry,
  RungTraceSnapshot,
  ScanResult,
  SeriesPath,
  TagRef,
  TimerDecl,
  TimerSnapshot,
  TimerState,
  TimerStatusBit,
} from './types';

export { MAX_INPUTS, validateProgram } from './validate';
export type { ValidationError, ValidationErrorCode, ValidationResult } from './validate';

export { assertInputVector, createInitialState, enumerateInputVectors } from './state';
export { stepScanCycle } from './scan';

export { deserializeProgram, serializeProgram } from './canonical';
export { circuitDigest } from './digest';
export { sha256Hex } from './sha256';
export { utf8Encode } from './utf8';

export { parseIlToCircuit, serializeCircuitToIl } from './iecIl';
export type { IlError, IlResult } from './iecIl';
