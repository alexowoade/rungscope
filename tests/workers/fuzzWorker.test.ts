/**
 * Unit tests for the Fuzz_Worker (`src/workers/fuzzWorker.ts`) using a simulated worker scope.
 *
 * The harness is a plain object with `onmessage` and `postMessage`, standing in for the Worker
 * global `self`. Tests deliver messages by calling `scope.onmessage` the way the browser would
 * and record everything the Worker posts back. They assert the `started` -> `result` / `failure`
 * sequence and the exact protocol message shapes.
 *
 * Requirements: 14.1, 14.2, 14.3
 */

import { describe, expect, it } from 'vitest';
import { PRESET_REGISTRY } from '../../src/presets/index';
import type { Preset } from '../../src/presets/index';
import { fuzzProgram } from '../../src/verifier/index';
import type { FuzzConfig } from '../../src/verifier/index';
import {
  handleFuzzMessage,
  handleFuzzRequest,
  installFuzzWorker,
  isFuzzRequestMessage,
} from '../../src/workers/fuzzWorker';
import type { FuzzWorkerScope } from '../../src/workers/fuzzWorker';
import type { FuzzRequestMessage, FuzzResponseMessage } from '../../src/workers/protocol';

interface FakeScope extends FuzzWorkerScope {
  readonly posted: FuzzResponseMessage[];
  /** Deliver a payload as the browser would: through the installed `onmessage` handler. */
  deliver(data: unknown): void;
}

function createFakeScope(): FakeScope {
  const posted: FuzzResponseMessage[] = [];
  const scope: FakeScope = {
    posted,
    onmessage: null,
    postMessage(message: FuzzResponseMessage): void {
      posted.push(message);
    },
    deliver(data: unknown): void {
      if (scope.onmessage === null) throw new Error('no onmessage handler installed');
      scope.onmessage({ data } as MessageEvent<unknown>);
    },
  };
  return scope;
}

const CONVEYOR: Preset = (() => {
  const preset = PRESET_REGISTRY[0];
  if (preset === undefined) throw new Error('preset registry is empty');
  return preset;
})();

const THERMAL: Preset = (() => {
  const preset = PRESET_REGISTRY[1];
  if (preset === undefined) throw new Error('preset registry has fewer than two presets');
  return preset;
})();

const CONFIG: FuzzConfig = { seed: 42, runs: 200, maxLen: 15 };

function makeRequest(
  requestId: string,
  overrides: Partial<Pick<FuzzRequestMessage, 'program' | 'invariant' | 'config'>> = {},
): FuzzRequestMessage {
  return {
    type: 'request',
    requestId,
    program: CONVEYOR.faulty,
    invariant: CONVEYOR.invariant,
    config: CONFIG,
    ...overrides,
  };
}

describe('Fuzz_Worker message handling', () => {
  it('posts started then result, echoing the requestId, for a valid request', () => {
    const scope = createFakeScope();
    installFuzzWorker(scope);

    scope.deliver(makeRequest('req-1'));

    expect(scope.posted).toHaveLength(2);
    const [started, result] = scope.posted;
    expect(started).toEqual({ type: 'started', requestId: 'req-1' });
    expect(Object.keys(started as object).sort()).toEqual(['requestId', 'type']);
    expect(result?.type).toBe('result');
    expect(Object.keys(result as object).sort()).toEqual(['requestId', 'result', 'type']);
    expect(result?.requestId).toBe('req-1');
  });

  it('result payload is exactly what fuzzProgram returns for the same program, invariant, and config', () => {
    const scope = createFakeScope();
    installFuzzWorker(scope);

    scope.deliver(makeRequest('req-2'));

    const expected = fuzzProgram(CONVEYOR.faulty, CONVEYOR.invariant, CONFIG);
    expect(expected.ok).toBe(true);
    const response = scope.posted[1];
    expect(response).toEqual({ type: 'result', requestId: 'req-2', result: expected });
  });

  it('posts a FuzzErrorResult inside a result message (not a failure) for a program/invariant mismatch', () => {
    const scope = createFakeScope();
    installFuzzWorker(scope);
    // The thermal invariant references tags the conveyor program does not declare.
    const request = makeRequest('req-err', { invariant: THERMAL.invariant });
    const expected = fuzzProgram(request.program, request.invariant, request.config);
    expect(expected.ok).toBe(false);

    scope.deliver(request);

    expect(scope.posted.map((m) => m.type)).toEqual(['started', 'result']);
    expect(scope.posted[1]).toEqual({ type: 'result', requestId: 'req-err', result: expected });
  });

  it('posts started then failure with the error text when fuzzProgram throws', () => {
    const scope = createFakeScope();
    installFuzzWorker(scope);
    // A non-integer seed makes fuzzProgram throw a RangeError.
    const request = makeRequest('req-throw', { config: { seed: 1.5 } });
    let thrown = '';
    try {
      fuzzProgram(request.program, request.invariant, request.config);
    } catch (error) {
      thrown = (error as Error).message;
    }
    expect(thrown).not.toBe('');

    expect(() => scope.deliver(request)).not.toThrow();

    expect(scope.posted).toHaveLength(2);
    expect(scope.posted[0]).toEqual({ type: 'started', requestId: 'req-throw' });
    const failure = scope.posted[1];
    expect(failure).toEqual({ type: 'failure', requestId: 'req-throw', message: thrown });
    expect(Object.keys(failure as object).sort()).toEqual(['message', 'requestId', 'type']);
  });

  it('answers each request in order, tagging every response with its own requestId', () => {
    const scope = createFakeScope();
    installFuzzWorker(scope);

    scope.deliver(makeRequest('a'));
    scope.deliver(makeRequest('b', { config: { seed: 1.5 } }));

    expect(scope.posted.map((m) => `${m.type}:${m.requestId}`)).toEqual([
      'started:a',
      'result:a',
      'started:b',
      'failure:b',
    ]);
  });

  it('is deterministic: identical requests yield identical responses', () => {
    const first = createFakeScope();
    const second = createFakeScope();
    installFuzzWorker(first);
    installFuzzWorker(second);

    first.deliver(makeRequest('same'));
    second.deliver(makeRequest('same'));

    expect(second.posted).toEqual(first.posted);
  });
});

describe('Fuzz_Worker message filtering', () => {
  it.each([
    ['null', null],
    ['a string', 'request'],
    ['an empty object', {}],
    ['an unknown type', { type: 'cancel', requestId: 'x' }],
    ['a response-type message', { type: 'started', requestId: 'x' }],
    ['a request without a requestId', { type: 'request' }],
    ['a request with a numeric requestId', { type: 'request', requestId: 7 }],
  ])('ignores %s and posts nothing', (_label, payload) => {
    const scope = createFakeScope();
    installFuzzWorker(scope);

    expect(() => scope.deliver(payload)).not.toThrow();

    expect(scope.posted).toEqual([]);
    expect(isFuzzRequestMessage(payload)).toBe(false);
    expect(handleFuzzMessage(payload, () => undefined)).toBe(false);
  });

  it('isFuzzRequestMessage accepts a well-formed request', () => {
    expect(isFuzzRequestMessage(makeRequest('ok'))).toBe(true);
  });
});

describe('Fuzz_Worker exported handlers', () => {
  it('handleFuzzRequest posts through the supplied function in order', () => {
    const posted: FuzzResponseMessage[] = [];

    handleFuzzRequest(makeRequest('direct'), (message) => posted.push(message));

    expect(posted.map((m) => m.type)).toEqual(['started', 'result']);
  });

  it('handleFuzzMessage returns true and posts for a request payload', () => {
    const posted: FuzzResponseMessage[] = [];

    const handled = handleFuzzMessage(makeRequest('msg'), (message) => posted.push(message));

    expect(handled).toBe(true);
    expect(posted.map((m) => m.requestId)).toEqual(['msg', 'msg']);
  });

  it('installFuzzWorker replaces onmessage and leaves the scope without other side effects', () => {
    const scope = createFakeScope();
    expect(scope.onmessage).toBeNull();

    installFuzzWorker(scope);

    expect(typeof scope.onmessage).toBe('function');
    expect(scope.posted).toEqual([]);
  });
});
