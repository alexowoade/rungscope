/**
 * Fuzz_Client: owns the Fuzz_Worker lifecycle on the main thread (impure shell).
 *
 * It speaks only the Fuzz_Protocol in `src/workers/protocol.ts` and never imports `fuzzProgram`
 * (Requirements 14.2, 14.11). It satisfies `FuzzPort` from `src/ui/session.ts` structurally.
 *
 * - Only responses for the most recently posted `requestId` reach the handlers (Requirement 14.5).
 * - `cancel()` terminates the Worker; the next `post` constructs a fresh one (Requirement 14.6).
 * - If constructing the Worker throws, `supported` is `false` (Requirement 14.9).
 * - Both a `failure` message and the Worker's native `error` event go to `onFailure` (Requirement 14.8).
 *
 * Requirements: 14.5, 14.6, 14.8, 14.9
 */

import type {
  FuzzRequestMessage,
  FuzzResponseMessage,
} from "../workers/protocol";
import type { FuzzErrorResult, FuzzResult } from "../verifier/index";

/** Callbacks invoked with the response to the latest posted request. */
export interface FuzzClientHandlers {
  readonly onStarted?: (requestId: string) => void;
  readonly onResult: (
    requestId: string,
    result: FuzzResult | FuzzErrorResult,
  ) => void;
  readonly onFailure: (requestId: string, message: string) => void;
}

/** Constructs the real module Worker; Vite bundles the target as its own chunk. */
function createFuzzWorker(): Worker {
  return new Worker(new URL("../workers/fuzzWorker.ts", import.meta.url), {
    type: "module",
  });
}

const UNSUPPORTED_MESSAGE =
  "Fuzzing unavailable: module Web Workers are not supported";

export class FuzzClient {
  /** `false` if constructing the Worker threw (Requirement 14.9). */
  supported: boolean;

  private worker: Worker | null = null;
  private latestRequestId: string | null = null;
  /** True from `post` until the latest request's result or failure arrives. */
  private inFlight = false;

  constructor(private readonly createWorker: () => Worker = createFuzzWorker) {
    this.supported = true;
    try {
      this.worker = this.createWorker();
    } catch {
      this.worker = null;
      this.supported = false;
    }
  }

  post(request: FuzzRequestMessage, handlers: FuzzClientHandlers): void {
    if (!this.supported) {
      handlers.onFailure(request.requestId, UNSUPPORTED_MESSAGE);
      return;
    }

    // A run still in flight blocks the Worker thread, so replace the Worker rather than queue behind it.
    if (this.inFlight) this.terminate();

    const worker = this.ensureWorker();
    if (worker === null) {
      this.latestRequestId = null;
      this.inFlight = false;
      handlers.onFailure(request.requestId, UNSUPPORTED_MESSAGE);
      return;
    }

    const requestId = request.requestId;
    this.latestRequestId = requestId;
    this.inFlight = true;

    worker.onmessage = (event: MessageEvent<FuzzResponseMessage>): void => {
      if (this.worker !== worker) return;
      const message = event.data;
      if (message.requestId !== this.latestRequestId) return;
      switch (message.type) {
        case "started":
          handlers.onStarted?.(message.requestId);
          break;
        case "result":
          this.inFlight = false;
          handlers.onResult(message.requestId, message.result);
          break;
        case "failure":
          this.inFlight = false;
          handlers.onFailure(message.requestId, message.message);
          break;
      }
    };
    worker.onerror = (event: ErrorEvent): void => {
      if (this.worker !== worker) return;
      if (this.latestRequestId === null || !this.inFlight) return;
      const id = this.latestRequestId;
      this.inFlight = false;
      handlers.onFailure(id, event.message || "Fuzz worker error");
    };

    worker.postMessage(request);
  }

  /** Terminates the Worker and forgets the latest request; the next `post` builds a new Worker. */
  cancel(): void {
    this.terminate();
    this.latestRequestId = null;
    this.inFlight = false;
  }

  private ensureWorker(): Worker | null {
    if (this.worker !== null) return this.worker;
    try {
      this.worker = this.createWorker();
    } catch {
      this.worker = null;
      this.supported = false;
    }
    return this.worker;
  }

  private terminate(): void {
    const worker = this.worker;
    if (worker === null) return;
    this.worker = null;
    worker.onmessage = null;
    worker.onerror = null;
    worker.terminate();
  }
}
