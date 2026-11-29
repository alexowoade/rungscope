/// <reference lib="webworker" />
/**
 * Fuzz_Worker: runs `fuzzProgram` off the main thread.
 *
 * Protocol (see `./protocol.ts`): on a `FuzzRequestMessage` the Worker posts `started`, runs
 * `fuzzProgram(program, invariant, config)` synchronously, then posts either `result` (the
 * `FuzzResult | FuzzErrorResult` it returned) or, if it threw, `failure` with the error text.
 * Every response carries the request's `requestId`.
 *
 * This is the only module outside tests allowed to import `fuzzProgram` (Requirements 14.2, 14.11).
 * It contains no `Math.random` / `Date.now`: all randomness comes from `config.seed`.
 *
 * Testability: the logic lives in the exported `handleFuzzRequest` / `handleFuzzMessage`, which take
 * a `post` function, and `installFuzzWorker`, which takes any scope-like object. The module's own
 * wiring to the real Worker `self` runs only inside a `WorkerGlobalScope`, so importing this module
 * on the main thread or in Node/jsdom tests has no side effects.
 *
 * Requirements: 14.1, 14.2, 14.11
 */

import { fuzzProgram } from "../verifier/index";
import type {
  FuzzFailureMessage,
  FuzzRequestMessage,
  FuzzResponseMessage,
  FuzzResultMessage,
  FuzzStartedMessage,
} from "./protocol";

/** Function used to send a response back to the client (`self.postMessage` in the real Worker). */
export type FuzzPost = (message: FuzzResponseMessage) => void;

/** The minimal slice of a Worker global scope that the Fuzz_Worker needs. */
export interface FuzzWorkerScope {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: FuzzResponseMessage): void;
}

/** Narrow an unknown message payload to a `FuzzRequestMessage` (checks the discriminant and id). */
export function isFuzzRequestMessage(data: unknown): data is FuzzRequestMessage {
  if (typeof data !== "object" || data === null) return false;
  const candidate = data as { type?: unknown; requestId?: unknown };
  return candidate.type === "request" && typeof candidate.requestId === "string";
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Handle one request: post `started`, run `fuzzProgram`, then post `result` or `failure`.
 * Never throws; a throwing `fuzzProgram` becomes a `failure` message.
 */
export function handleFuzzRequest(
  request: FuzzRequestMessage,
  post: FuzzPost,
): void {
  const started: FuzzStartedMessage = {
    type: "started",
    requestId: request.requestId,
  };
  post(started);

  let response: FuzzResultMessage | FuzzFailureMessage;
  try {
    const result = fuzzProgram(request.program, request.invariant, request.config);
    response = { type: "result", requestId: request.requestId, result };
  } catch (error) {
    response = {
      type: "failure",
      requestId: request.requestId,
      message: errorText(error),
    };
  }
  post(response);
}

/**
 * Handle a raw message payload. Payloads that are not `FuzzRequestMessage`s are ignored.
 * Returns whether the payload was handled as a request.
 */
export function handleFuzzMessage(data: unknown, post: FuzzPost): boolean {
  if (!isFuzzRequestMessage(data)) return false;
  handleFuzzRequest(data, post);
  return true;
}

/** Wire `scope.onmessage` to the handler, posting responses through `scope.postMessage`. */
export function installFuzzWorker(scope: FuzzWorkerScope): void {
  scope.onmessage = (event: MessageEvent<unknown>): void => {
    handleFuzzMessage(event.data, (message) => scope.postMessage(message));
  };
}

/** True only when running inside a dedicated Worker global scope. */
function isWorkerGlobalScope(): boolean {
  return (
    typeof WorkerGlobalScope !== "undefined" &&
    typeof self !== "undefined" &&
    self instanceof WorkerGlobalScope
  );
}

if (isWorkerGlobalScope()) {
  installFuzzWorker(self as unknown as FuzzWorkerScope);
}
