/**
 * Fuzz_Protocol: the typed messages exchanged between the Fuzz_Client (main thread) and the
 * Fuzz_Worker (`src/workers/fuzzWorker.ts`).
 *
 * Types only. This module has no runtime code, no DOM access, and imports only types from the
 * Engine_API index modules. Every response carries the `requestId` of the request it answers so
 * the client can discard stale responses (Requirement 14.5).
 *
 * `FuzzRequestMessage` is structurally `FuzzRequestEnvelope` from `src/ui/session.ts`: the
 * `buildFuzzRequest` payload plus `type: "request"` and `requestId`.
 *
 * Requirements: 14.3
 */

import type { Program } from "../plc/index";
import type {
  FuzzConfig,
  FuzzErrorResult,
  FuzzResult,
  Invariant,
} from "../verifier/index";

/** Client to Worker: run `fuzzProgram(program, invariant, config)`. */
export interface FuzzRequestMessage {
  readonly type: "request";
  readonly requestId: string;
  readonly program: Program;
  readonly invariant: Invariant;
  readonly config: FuzzConfig;
}

/** Worker to client: the request was received and fuzzing is starting. */
export interface FuzzStartedMessage {
  readonly type: "started";
  readonly requestId: string;
}

/** Worker to client: `fuzzProgram` returned, with either a `FuzzResult` or a `FuzzErrorResult`. */
export interface FuzzResultMessage {
  readonly type: "result";
  readonly requestId: string;
  readonly result: FuzzResult | FuzzErrorResult;
}

/** Worker to client: `fuzzProgram` threw; `message` is the error text. */
export interface FuzzFailureMessage {
  readonly type: "failure";
  readonly requestId: string;
  readonly message: string;
}

/** Every message the Worker can post back to the client. */
export type FuzzResponseMessage =
  | FuzzStartedMessage
  | FuzzResultMessage
  | FuzzFailureMessage;
