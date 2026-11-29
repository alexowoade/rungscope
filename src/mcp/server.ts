/**
 * RungScope Verifier: a zero-dependency MCP server over stdio (newline-delimited JSON-RPC 2.0).
 *
 * Wraps the deterministic engine (`parseIlToCircuit`, `verifyProgramBFS`, `runFmeaSweep`, the
 * preset registry) behind three tools:
 * - `verify_plc_il`   bounded BFS verdict, receipt, causal blame, counterexample trace
 * - `fmea_sweep_il`   stuck-at-0 / stuck-at-1 sensor fault matrix
 * - `list_presets`    the three built-in hazard presets as faulty and fixed IL
 *
 * Tool output is deterministic: identical IL and bounds give byte-identical JSON. The wall-clock
 * `elapsedMs` of the receipt is deliberately left out for that reason.
 *
 * Built into `powers/rungscope-verifier/scripts/mcp-server.mjs` by `npm run build:power`.
 * This file reads stdin and writes stdout through `globalThis.process`, so it needs no Node
 * typings and imports no Node built-ins. Importing the engine modules directly (not the
 * `verifier/index` barrel) keeps fast-check out of the bundle.
 */

import { parseIlToCircuit, serializeCircuitToIl } from '../plc/iecIl';
import type { Bit, Program } from '../plc/types';
import { PRESET_REGISTRY } from '../presets/registry';
import { DEFAULT_BOUNDS, verifyProgramBFS, type BfsBounds } from '../verifier/bfs';
import type { BlameReport } from '../verifier/blame';
import { runFmeaSweep } from '../verifier/fmea';
import { renderInvariant, type Invariant } from '../verifier/invariant';
import type { CounterexampleTrace } from '../verifier/replay';

// ---------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
interface JsonObject {
  readonly [key: string]: Json;
}

const SERVER_NAME = 'rungscope-verifier';
const SERVER_VERSION = '1.0.0';
const SUPPORTED_PROTOCOLS: readonly string[] = ['2025-06-18', '2025-03-26', '2024-11-05'];

/** Upper limits keep one call from monopolizing the process. */
const MAX_IL_CHARS = 100_000;
const MAX_DEPTH_LIMIT = 64;
const MAX_STATES_LIMIT = 100_000;

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

class ToolInputError extends Error {}

interface ParsedCircuit {
  readonly program: Program;
  readonly invariant: Invariant;
  readonly bounds: BfsBounds;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBound(args: Record<string, unknown>, key: keyof BfsBounds, min: number, max: number): number {
  const raw = args[key];
  if (raw === undefined) return DEFAULT_BOUNDS[key];
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new ToolInputError(`${key} must be an integer in [${String(min)}, ${String(max)}].`);
  }
  return raw;
}

/** Validates arguments and parses the IL. Throws `ToolInputError` on bad input. */
function readCircuit(args: Record<string, unknown>): ParsedCircuit | JsonObject {
  const il = args['il'];
  if (typeof il !== 'string' || il.trim() === '') throw new ToolInputError('il must be a non-empty string of IEC 61131-3 IL text.');
  if (il.length > MAX_IL_CHARS) throw new ToolInputError(`il exceeds ${String(MAX_IL_CHARS)} characters.`);
  const bounds: BfsBounds = {
    maxDepth: readBound(args, 'maxDepth', 0, MAX_DEPTH_LIMIT),
    maxStates: readBound(args, 'maxStates', 1, MAX_STATES_LIMIT),
  };
  const parsed = parseIlToCircuit(il);
  if (!parsed.ok) {
    return { ok: false, stage: 'parse', errors: parsed.errors.map((e) => ({ line: e.line, message: e.message })) };
  }
  return { program: parsed.program, invariant: parsed.invariant, bounds };
}

function isParsed(value: ParsedCircuit | JsonObject): value is ParsedCircuit {
  return 'program' in value && 'invariant' in value && 'bounds' in value;
}

function compactTrace(trace: CounterexampleTrace): Json[] {
  return trace.map((step) => {
    const timers: Record<string, Json> = {};
    for (const [name, t] of Object.entries(step.state.timers)) {
      timers[name] = { EN: t.EN, TT: t.TT, DN: t.DN, acc: t.acc, preset: t.preset };
    }
    const input: Record<string, Bit> = { ...step.input };
    const bits: Record<string, Bit> = { ...step.state.bits };
    return {
      scan: step.snapshot.scan,
      input,
      energizedRungs: step.snapshot.rungs.filter((r) => r.condition).map((r) => r.id),
      bits,
      timers,
    };
  });
}

function blameJson(blame: BlameReport): JsonObject {
  return {
    summary: blame.summary,
    entries: blame.entries.map((e) => ({
      scan: e.scan,
      rungIndex: e.rungIndex,
      rungId: e.rungId,
      op: e.op,
      tag: e.tag,
      ...(e.status === undefined ? {} : { status: e.status }),
      value: e.value,
      sentence: e.sentence,
    })),
  };
}

function verifyPlcIl(args: Record<string, unknown>): JsonObject {
  const circuit = readCircuit(args);
  if (!isParsed(circuit)) return circuit;
  const result = verifyProgramBFS(circuit.program, circuit.invariant, circuit.bounds);
  if (!result.ok) {
    return {
      ok: false,
      stage: 'validate',
      errors: result.errors.map((e) => ({ code: e.code, message: e.message })),
    };
  }
  const r = result.receipt;
  return {
    ok: true,
    verdict: r.verdict,
    receipt: {
      circuitDigest: r.circuitDigest,
      invariant: r.invariant,
      exploredStates: r.exploredStates,
      depthReached: r.depthReached,
      maxDepth: r.maxDepth,
      maxStates: r.maxStates,
      boundHit: r.boundHit,
      truncated: r.truncated,
      counterexampleLength: r.counterexampleLength,
    },
    blame: result.blame === undefined ? null : blameJson(result.blame),
    counterexample: compactTrace(result.trace),
  };
}

function fmeaSweepIl(args: Record<string, unknown>): JsonObject {
  const circuit = readCircuit(args);
  if (!isParsed(circuit)) return circuit;
  const result = runFmeaSweep(circuit.program, circuit.invariant, circuit.bounds);
  if (!result.ok) {
    return {
      ok: false,
      stage: 'validate',
      errors: result.errors.map((e) => ({ code: e.code, message: e.message })),
    };
  }
  const rows = result.rows.map((row) => ({
    input: row.input,
    stuck: row.stuck,
    verdict: row.verdict,
    depthReached: row.depthReached,
    exploredStates: row.exploredStates,
    boundHit: row.boundHit,
    truncated: row.truncated,
    wiringGuidance: row.wiringGuidance,
    counterexample: row.counterexample === undefined ? null : compactTrace(row.counterexample),
  }));
  return {
    ok: true,
    invariant: renderInvariant(circuit.invariant),
    maxDepth: circuit.bounds.maxDepth,
    maxStates: circuit.bounds.maxStates,
    violations: rows.filter((r) => r.verdict === 'VIOLATION').length,
    cases: rows.length,
    matrix: rows,
  };
}

function listPresets(): JsonObject {
  return {
    ok: true,
    presets: PRESET_REGISTRY.map((p) => ({
      id: p.meta.id,
      title: p.meta.title,
      hazard: p.meta.hazard,
      consequence: p.meta.consequence,
      fix: p.meta.fix,
      invariant: renderInvariant(p.invariant),
      faultyIl: serializeCircuitToIl(p.faulty, p.invariant),
      fixedIl: serializeCircuitToIl(p.fixed, p.invariant),
    })),
  };
}

// ---------------------------------------------------------------------------
// Tool catalogue
// ---------------------------------------------------------------------------

const IL_PROPERTIES: JsonObject = {
  il: {
    type: 'string',
    description:
      'IEC 61131-3 Instruction List circuit: INPUTS/BITS/TIMERS declarations, one RUNG <id> block per rung (LD/LDN/AND/ANDN/AND(/OR/ORN/OR(/) then ST/S/R/TON outputs), and one INVARIANT line such as INVARIANT IMPLIES(E_Stop, NOT(Motor)).',
  },
  maxDepth: {
    type: 'integer',
    minimum: 0,
    maximum: MAX_DEPTH_LIMIT,
    description: `Maximum scan depth to explore. Default ${String(DEFAULT_BOUNDS.maxDepth)}.`,
  },
  maxStates: {
    type: 'integer',
    minimum: 1,
    maximum: MAX_STATES_LIMIT,
    description: `Maximum distinct states to explore. Default ${String(DEFAULT_BOUNDS.maxStates)}.`,
  },
};

const TOOLS: readonly JsonObject[] = [
  {
    name: 'verify_plc_il',
    description:
      'Verify IEC 61131-3 IL text with the deterministic bounded BFS model checker. Returns verdict (SAFE, VIOLATION, BOUNDED_SAFE), receipt (exploredStates, depthReached, maxDepth, boundHit, truncated, circuitDigest), causal blame, and the minimum-depth counterexample trace.',
    inputSchema: { type: 'object', properties: IL_PROPERTIES, required: ['il'], additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'fmea_sweep_il',
    description:
      'Run the single-point sensor fault sweep on IEC 61131-3 IL text. Pins every input stuck-at-0 (open wire) and stuck-at-1 (welded switch), re-verifies each, and returns the fault matrix with wiring guidance and counterexamples.',
    inputSchema: { type: 'object', properties: IL_PROPERTIES, required: ['il'], additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_presets',
    description:
      'List the three built-in industrial hazard presets with hazard, consequence, fix, invariant, and the faulty and fixed IEC 61131-3 IL source.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
];

interface ToolResult {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly isError?: true;
}

function toolResult(payload: JsonObject, isError: boolean): ToolResult {
  const content = [{ type: 'text' as const, text: JSON.stringify(payload) }];
  return isError ? { content, isError: true } : { content };
}

function callTool(name: string, args: Record<string, unknown>): ToolResult {
  try {
    const payload =
      name === 'verify_plc_il' ? verifyPlcIl(args) : name === 'fmea_sweep_il' ? fmeaSweepIl(args) : listPresets();
    return toolResult(payload, payload['ok'] === false);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return toolResult({ ok: false, stage: 'input', error: message }, true);
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 dispatch
// ---------------------------------------------------------------------------

type RpcId = string | number | null;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

function reply(id: RpcId, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function fail(id: RpcId, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}

/**
 * Handles one JSON-RPC message (one line of input). Returns the serialized response, or
 * `undefined` for notifications and client responses, which never get a reply.
 */
export function handleMessage(line: string): string | undefined {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return fail(null, PARSE_ERROR, 'Parse error.');
  }
  if (!isRecord(message) || message['jsonrpc'] !== '2.0') {
    return fail(null, INVALID_REQUEST, 'Expected a JSON-RPC 2.0 request object.');
  }
  const method = message['method'];
  if (typeof method !== 'string') {
    // A response to a server-initiated request carries no method; this server sends none.
    return 'result' in message || 'error' in message ? undefined : fail(null, INVALID_REQUEST, 'Missing method.');
  }
  // No id means a notification (for example notifications/initialized): never answered.
  if (!('id' in message)) return undefined;
  const id = message['id'];
  if (typeof id !== 'string' && typeof id !== 'number') {
    return fail(null, INVALID_REQUEST, 'id must be a string or number.');
  }
  const params = isRecord(message['params']) ? message['params'] : {};

  switch (method) {
    case 'initialize': {
      const requested = params['protocolVersion'];
      const protocolVersion =
        typeof requested === 'string' && SUPPORTED_PROTOCOLS.includes(requested)
          ? requested
          : (SUPPORTED_PROTOCOLS[0] as string);
      return reply(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
    }
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: TOOLS });
    case 'tools/call': {
      const name = params['name'];
      if (typeof name !== 'string' || !TOOLS.some((t) => t['name'] === name)) {
        return fail(id, INVALID_PARAMS, `Unknown tool: ${typeof name === 'string' ? name : String(name)}.`);
      }
      const args = params['arguments'];
      if (args !== undefined && !isRecord(args)) return fail(id, INVALID_PARAMS, 'arguments must be an object.');
      return reply(id, callTool(name, args ?? {}));
    }
    default:
      return fail(id, METHOD_NOT_FOUND, `Method not found: ${method}.`);
  }
}

// ---------------------------------------------------------------------------
// stdio transport
// ---------------------------------------------------------------------------

interface NodeProcessLike {
  readonly stdin: {
    setEncoding(encoding: string): void;
    on(event: 'data', listener: (chunk: string) => void): void;
    on(event: 'end', listener: () => void): void;
  };
  readonly stdout: { write(text: string): unknown };
}

function serve(proc: NodeProcessLike): void {
  let buffer = '';
  const dispatch = (line: string): void => {
    if (line.trim() === '') return;
    const out = handleMessage(line);
    if (out !== undefined) proc.stdout.write(`${out}\n`);
  };
  proc.stdin.setEncoding('utf8');
  proc.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      dispatch(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  });
  proc.stdin.on('end', () => {
    dispatch(buffer);
    buffer = '';
  });
}

const host = globalThis as { readonly process?: NodeProcessLike };
if (host.process !== undefined) serve(host.process);
