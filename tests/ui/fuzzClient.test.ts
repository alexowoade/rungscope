/**
 * Unit tests for the Fuzz_Client (`src/ui/fuzzClient.ts`) driven by a fake Worker.
 *
 * The client takes an injected `createWorker` factory, so no real Worker is ever constructed.
 * The fake records posted messages and termination, and lets a test deliver Fuzz_Protocol
 * responses and native error events.
 *
 * Requirements: 14.5, 14.6, 14.8, 14.9, 19.9
 */

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { PRESET_REGISTRY } from '../../src/presets/index';
import type { FuzzErrorResult, FuzzResult } from '../../src/verifier/index';
import { FuzzClient } from '../../src/ui/fuzzClient';
import type { FuzzClientHandlers } from '../../src/ui/fuzzClient';
import type {
  FuzzRequestMessage,
  FuzzResponseMessage,
} from '../../src/workers/protocol';

const UNSUPPORTED_MESSAGE = 'Fuzzing unavailable: module Web Workers are not supported';

type MessageHandler = (event: MessageEvent<FuzzResponseMessage>) => void;
type ErrorHandler = (event: ErrorEvent) => void;

/** Minimal stand-in for the parts of `Worker` that `FuzzClient` touches. */
class FakeWorker {
  onmessage: MessageHandler | null = null;
  onerror: ErrorHandler | null = null;
  readonly posted: FuzzRequestMessage[] = [];
  terminateCount = 0;

  postMessage(message: FuzzRequestMessage): void {
    this.posted.push(message);
  }

  terminate(): void {
    this.terminateCount += 1;
  }

  /** Delivers a response through the currently installed `onmessage` handler. */
  emit(message: FuzzResponseMessage): void {
    this.onmessage?.({ data: message } as MessageEvent<FuzzResponseMessage>);
  }

  /** Delivers a native `error` event through the currently installed `onerror` handler. */
  emitError(message: string): void {
    this.onerror?.({ message } as ErrorEvent);
  }
}

/** A factory that records every FakeWorker it hands out. */
function makeFactory(): { createWorker: () => Worker; workers: FakeWorker[] } {
  const workers: FakeWorker[] = [];
  const createWorker = (): Worker => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker as unknown as Worker;
  };
  return { createWorker, workers };
}

function throwingFactory(): () => Worker {
  return () => {
    throw new Error('module workers unsupported');
  };
}

const preset = PRESET_REGISTRY[0]!;

function request(requestId: string): FuzzRequestMessage {
  return {
    type: 'request',
    requestId,
    program: preset.faulty,
    invariant: preset.invariant,
    config: { seed: 42, runs: 10, maxLen: 5 },
  };
}

const FUZZ_RESULT: FuzzResult = {
  ok: true,
  outcome: 'NO_VIOLATION_FOUND',
  seed: 42,
  runs: 10,
};

const FUZZ_ERROR_RESULT: FuzzErrorResult = { ok: false, errors: [] };

interface Spies {
  readonly handlers: FuzzClientHandlers;
  readonly onStarted: ReturnType<typeof vi.fn>;
  readonly onResult: ReturnType<typeof vi.fn>;
  readonly onFailure: ReturnType<typeof vi.fn>;
}

function makeHandlers(): Spies {
  const onStarted = vi.fn();
  const onResult = vi.fn();
  const onFailure = vi.fn();
  return { handlers: { onStarted, onResult, onFailure }, onStarted, onResult, onFailure };
}

describe('FuzzClient construction', () => {
  it('is supported and builds exactly one Worker when the factory succeeds', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    expect(client.supported).toBe(true);
    expect(workers).toHaveLength(1);
  });

  it('is unsupported when the factory throws (Req 14.9)', () => {
    const client = new FuzzClient(throwingFactory());
    expect(client.supported).toBe(false);
  });
});

describe('FuzzClient.post', () => {
  it('posts the exact request message to the Worker', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const req = request('r1');
    client.post(req, makeHandlers().handlers);
    expect(workers[0]!.posted).toEqual([req]);
    expect(workers[0]!.posted[0]).toBe(req);
  });

  it('forwards started, result, and ErrorResult responses for the latest request', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);

    workers[0]!.emit({ type: 'started', requestId: 'r1' });
    expect(spies.onStarted).toHaveBeenCalledExactlyOnceWith('r1');

    workers[0]!.emit({ type: 'result', requestId: 'r1', result: FUZZ_RESULT });
    expect(spies.onResult).toHaveBeenCalledExactlyOnceWith('r1', FUZZ_RESULT);

    client.post(request('r2'), spies.handlers);
    workers[0]!.emit({ type: 'result', requestId: 'r2', result: FUZZ_ERROR_RESULT });
    expect(spies.onResult).toHaveBeenLastCalledWith('r2', FUZZ_ERROR_RESULT);
    expect(spies.onFailure).not.toHaveBeenCalled();
  });

  it('tolerates a started response when no onStarted handler is given', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const onResult = vi.fn();
    const onFailure = vi.fn();
    client.post(request('r1'), { onResult, onFailure });
    expect(() => workers[0]!.emit({ type: 'started', requestId: 'r1' })).not.toThrow();
    expect(onResult).not.toHaveBeenCalled();
  });

  it('reuses the same Worker for a new request once the previous one has completed', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    workers[0]!.emit({ type: 'result', requestId: 'r1', result: FUZZ_RESULT });

    client.post(request('r2'), spies.handlers);
    expect(workers).toHaveLength(1);
    expect(workers[0]!.terminateCount).toBe(0);
    expect(workers[0]!.posted.map((m) => m.requestId)).toEqual(['r1', 'r2']);
  });
});

describe('FuzzClient stale-response filtering (Req 14.5)', () => {
  it('discards responses whose requestId is not the latest posted', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    workers[0]!.emit({ type: 'result', requestId: 'r1', result: FUZZ_RESULT });
    client.post(request('r2'), spies.handlers);
    spies.onResult.mockClear();

    workers[0]!.emit({ type: 'started', requestId: 'r1' });
    workers[0]!.emit({ type: 'result', requestId: 'r1', result: FUZZ_RESULT });
    workers[0]!.emit({ type: 'failure', requestId: 'r1', message: 'late' });
    workers[0]!.emit({ type: 'result', requestId: 'unknown', result: FUZZ_RESULT });

    expect(spies.onStarted).not.toHaveBeenCalled();
    expect(spies.onResult).not.toHaveBeenCalled();
    expect(spies.onFailure).not.toHaveBeenCalled();
  });

  it('discards a late message delivered through a replaced Worker handler', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    const oldHandler = workers[0]!.onmessage!;
    const oldErrorHandler = workers[0]!.onerror!;

    client.post(request('r2'), spies.handlers);

    oldHandler({
      data: { type: 'result', requestId: 'r1', result: FUZZ_RESULT },
    } as MessageEvent<FuzzResponseMessage>);
    oldHandler({
      data: { type: 'result', requestId: 'r2', result: FUZZ_RESULT },
    } as MessageEvent<FuzzResponseMessage>);
    oldErrorHandler({ message: 'late error' } as ErrorEvent);

    expect(spies.onResult).not.toHaveBeenCalled();
    expect(spies.onFailure).not.toHaveBeenCalled();
  });

  it('delivers only latest-id responses for any interleaving of ids (property)', () => {
    // **Validates: Requirements 14.5**
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('a', 'b', 'c'), { minLength: 1, maxLength: 20 }),
        (ids) => {
          const { createWorker, workers } = makeFactory();
          const client = new FuzzClient(createWorker);
          const onResult = vi.fn();
          client.post(request('latest'), { onResult, onFailure: vi.fn() });
          for (const id of ids) {
            workers[0]!.emit({ type: 'result', requestId: id, result: FUZZ_RESULT });
          }
          expect(onResult).not.toHaveBeenCalled();
          workers[0]!.emit({ type: 'result', requestId: 'latest', result: FUZZ_RESULT });
          expect(onResult).toHaveBeenCalledExactlyOnceWith('latest', FUZZ_RESULT);
        },
      ),
      { seed: 42 },
    );
  });
});

describe('FuzzClient failure handling (Req 14.8)', () => {
  it('routes a failure response to onFailure', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    workers[0]!.emit({ type: 'failure', requestId: 'r1', message: 'boom' });
    expect(spies.onFailure).toHaveBeenCalledExactlyOnceWith('r1', 'boom');
    expect(spies.onResult).not.toHaveBeenCalled();
  });

  it('routes a native Worker error event to onFailure for the latest request', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    workers[0]!.emitError('script crashed');
    expect(spies.onFailure).toHaveBeenCalledExactlyOnceWith('r1', 'script crashed');
  });

  it('uses a default message when the error event has none', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    workers[0]!.emitError('');
    expect(spies.onFailure).toHaveBeenCalledExactlyOnceWith('r1', 'Fuzz worker error');
  });

  it('ignores a native error event after the request has completed', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    workers[0]!.emit({ type: 'result', requestId: 'r1', result: FUZZ_RESULT });
    workers[0]!.emitError('after the fact');
    expect(spies.onFailure).not.toHaveBeenCalled();
  });

  it('reports a native error only once per request', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    workers[0]!.emitError('first');
    workers[0]!.emitError('second');
    expect(spies.onFailure).toHaveBeenCalledExactlyOnceWith('r1', 'first');
  });

  it('installs no handlers before the first post', () => {
    const { createWorker, workers } = makeFactory();
    new FuzzClient(createWorker);
    expect(workers[0]!.onmessage).toBeNull();
    expect(workers[0]!.onerror).toBeNull();
  });
});

describe('FuzzClient in-flight replacement', () => {
  it('terminates the busy Worker and posts the new request to a fresh one', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    client.post(request('r2'), spies.handlers);

    expect(workers).toHaveLength(2);
    expect(workers[0]!.terminateCount).toBe(1);
    expect(workers[0]!.onmessage).toBeNull();
    expect(workers[0]!.onerror).toBeNull();
    expect(workers[1]!.terminateCount).toBe(0);
    expect(workers[1]!.posted.map((m) => m.requestId)).toEqual(['r2']);

    workers[1]!.emit({ type: 'result', requestId: 'r2', result: FUZZ_RESULT });
    expect(spies.onResult).toHaveBeenCalledExactlyOnceWith('r2', FUZZ_RESULT);
  });

  it('does not deliver the replaced request’s response', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    client.post(request('r2'), spies.handlers);

    workers[0]!.emit({ type: 'result', requestId: 'r1', result: FUZZ_RESULT });
    workers[1]!.emit({ type: 'result', requestId: 'r1', result: FUZZ_RESULT });
    expect(spies.onResult).not.toHaveBeenCalled();
  });
});

describe('FuzzClient.cancel (Req 14.6)', () => {
  it('terminates the Worker and detaches its handlers', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    client.post(request('r1'), makeHandlers().handlers);
    client.cancel();
    expect(workers[0]!.terminateCount).toBe(1);
    expect(workers[0]!.onmessage).toBeNull();
    expect(workers[0]!.onerror).toBeNull();
  });

  it('delivers nothing from the cancelled run, even via a captured handler', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    const handler = workers[0]!.onmessage!;
    const errorHandler = workers[0]!.onerror!;
    client.cancel();

    handler({
      data: { type: 'result', requestId: 'r1', result: FUZZ_RESULT },
    } as MessageEvent<FuzzResponseMessage>);
    errorHandler({ message: 'late' } as ErrorEvent);
    expect(spies.onResult).not.toHaveBeenCalled();
    expect(spies.onFailure).not.toHaveBeenCalled();
  });

  it('constructs a new Worker on the next post', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    client.cancel();
    expect(workers).toHaveLength(1);

    client.post(request('r2'), spies.handlers);
    expect(workers).toHaveLength(2);
    expect(workers[1]!.posted.map((m) => m.requestId)).toEqual(['r2']);

    workers[1]!.emit({ type: 'result', requestId: 'r2', result: FUZZ_RESULT });
    expect(spies.onResult).toHaveBeenCalledExactlyOnceWith('r2', FUZZ_RESULT);
  });

  it('discards a response with the cancelled requestId after a re-post of the same id elsewhere', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    client.cancel();
    client.post(request('r2'), spies.handlers);
    workers[1]!.emit({ type: 'result', requestId: 'r1', result: FUZZ_RESULT });
    expect(spies.onResult).not.toHaveBeenCalled();
  });

  it('is safe to call repeatedly and before any post', () => {
    const { createWorker, workers } = makeFactory();
    const client = new FuzzClient(createWorker);
    client.cancel();
    client.cancel();
    expect(workers[0]!.terminateCount).toBe(1);
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    expect(workers).toHaveLength(2);
  });

  it('is safe on an unsupported client', () => {
    const client = new FuzzClient(throwingFactory());
    expect(() => client.cancel()).not.toThrow();
    expect(client.supported).toBe(false);
  });
});

describe('FuzzClient unsupported Worker (Req 14.9, 19.9)', () => {
  it('reports the unsupported message through onFailure instead of posting', () => {
    const client = new FuzzClient(throwingFactory());
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);
    expect(spies.onFailure).toHaveBeenCalledExactlyOnceWith('r1', UNSUPPORTED_MESSAGE);
    expect(spies.onResult).not.toHaveBeenCalled();
    expect(spies.onStarted).not.toHaveBeenCalled();
  });

  it('never retries the factory once unsupported', () => {
    const factory = vi.fn(throwingFactory());
    const client = new FuzzClient(factory);
    client.post(request('r1'), makeHandlers().handlers);
    client.post(request('r2'), makeHandlers().handlers);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('becomes unsupported with the same message if re-creating the Worker after cancel throws', () => {
    const workers: FakeWorker[] = [];
    let allow = true;
    const client = new FuzzClient(() => {
      if (!allow) throw new Error('no more workers');
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    });
    expect(client.supported).toBe(true);

    client.cancel();
    allow = false;
    const spies = makeHandlers();
    client.post(request('r1'), spies.handlers);

    expect(client.supported).toBe(false);
    expect(spies.onFailure).toHaveBeenCalledExactlyOnceWith('r1', UNSUPPORTED_MESSAGE);
    expect(workers).toHaveLength(1);
  });
});
