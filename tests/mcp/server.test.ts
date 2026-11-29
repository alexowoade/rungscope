/**
 * Smoke test for the RungScope Verifier power: spawns the built, standalone
 * `powers/rungscope-verifier/scripts/mcp-server.mjs` with plain `node` and talks to it over
 * stdio JSON-RPC 2.0. Run `npm run build:power` first.
 *
 * Every faulty-preset counterexample the server returns is also replayed independently through
 * the scan-cycle evaluator to prove it really violates the invariant.
 */
import { describe, expect, it } from 'vitest';
import { parseIlToCircuit } from '../../src/plc/iecIl';
import type { InputVector } from '../../src/plc/types';
import { evaluateInvariant } from '../../src/verifier/invariant';
import { replayTrace } from '../../src/verifier/replay';

// The repo has no Node typings, so the spawn API is described structurally and loaded with a
// non-literal specifier (same approach as the other tests: no `any`, no Node type package).
interface ChildLike {
  readonly stdin: { write(text: string): unknown; end(): unknown };
  readonly stdout: { setEncoding(encoding: string): unknown; on(event: 'data', cb: (chunk: string) => void): unknown };
  readonly stderr: { setEncoding(encoding: string): unknown; on(event: 'data', cb: (chunk: string) => void): unknown };
  on(event: 'close', cb: (code: number | null) => void): unknown;
  on(event: 'error', cb: (error: Error) => void): unknown;
}
interface ChildProcessModule {
  spawn(command: string, args: readonly string[], options: { readonly cwd: string }): ChildLike;
}

const ROOT = decodeURIComponent(new URL('../..', import.meta.url).pathname);
const SERVER = 'powers/rungscope-verifier/scripts/mcp-server.mjs';
const NODE_CHILD_PROCESS = 'node:child_process';

interface Rpc {
  readonly jsonrpc: '2.0';
  readonly id: number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

interface ToolPayload {
  readonly ok: boolean;
  readonly [key: string]: unknown;
}

interface ToolReply {
  readonly payload: ToolPayload;
  readonly isError: boolean;
  readonly raw: string;
}

/** Sends `requests` (one per line), closes stdin, and returns every response keyed by id. */
async function exchange(requests: readonly object[]): Promise<ReadonlyMap<number | null, Rpc>> {
  const { spawn } = (await import(/* @vite-ignore */ NODE_CHILD_PROCESS)) as ChildProcessModule;
  const child = spawn('node', [SERVER], { cwd: ROOT });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (err += chunk));
  const closed = new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`mcp-server exited with ${String(code)}: ${err} (run npm run build:power)`));
    });
  });
  for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  child.stdin.end();
  await closed;
  const responses = new Map<number | null, Rpc>();
  for (const line of out.split('\n').filter((l) => l.trim() !== '')) {
    const message = JSON.parse(line) as Rpc;
    responses.set(message.id, message);
  }
  return responses;
}

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } },
};
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };

function call(id: number, name: string, args: object): object {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } };
}

function toolReply(response: Rpc | undefined): ToolReply {
  const result = response?.result as { content: { type: string; text: string }[]; isError?: boolean } | undefined;
  expect(result, 'tool result').toBeDefined();
  const raw = result?.content[0]?.text ?? '';
  return { payload: JSON.parse(raw) as ToolPayload, isError: result?.isError === true, raw };
}

interface PresetEntry {
  readonly id: string;
  readonly invariant: string;
  readonly faultyIl: string;
  readonly fixedIl: string;
}

async function loadPresets(): Promise<readonly PresetEntry[]> {
  const responses = await exchange([initialize, initialized, call(2, 'list_presets', {})]);
  return toolReply(responses.get(2)).payload['presets'] as PresetEntry[];
}

interface CounterexampleStep {
  readonly scan: number;
  readonly input: InputVector;
}

describe('rungscope-verifier MCP server (stdio)', () => {
  it('answers initialize, ignores the initialized notification, and lists the three tools', async () => {
    const responses = await exchange([
      initialize,
      initialized,
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'no/such/method' },
    ]);

    const init = responses.get(1)?.result as { protocolVersion: string; serverInfo: { name: string; version: string }; capabilities: { tools: object } };
    expect(init.protocolVersion).toBe('2025-06-18');
    expect(init.serverInfo).toEqual({ name: 'rungscope-verifier', version: '1.0.0' });
    expect(init.capabilities.tools).toBeDefined();

    const tools = (responses.get(2)?.result as { tools: { name: string; inputSchema: { type: string } }[] }).tools;
    expect(tools.map((t) => t.name)).toEqual(['verify_plc_il', 'fmea_sweep_il', 'list_presets']);
    for (const tool of tools) expect(tool.inputSchema.type).toBe('object');

    // Notifications get no reply, so only the three requests were answered.
    expect(responses.size).toBe(3);
    expect(responses.get(3)?.error?.code).toBe(-32601);
  });

  it('returns the three presets with faulty and fixed IL', async () => {
    const presets = await loadPresets();
    expect(presets.map((p) => p.id)).toEqual(['dual-coil-conveyor-hazard', 'thermal-interlock-race', 'estop-timer-trap']);
    for (const p of presets) {
      expect(parseIlToCircuit(p.faultyIl).ok, p.id).toBe(true);
      expect(parseIlToCircuit(p.fixedIl).ok, p.id).toBe(true);
    }
  });

  it('verify_plc_il flags each faulty preset (replay-checked) and passes each fixed preset', async () => {
    const presets = await loadPresets();
    const responses = await exchange([
      initialize,
      initialized,
      ...presets.flatMap((p, i) => [
        call(10 + 2 * i, 'verify_plc_il', { il: p.faultyIl }),
        call(11 + 2 * i, 'verify_plc_il', { il: p.fixedIl }),
      ]),
    ]);

    presets.forEach((p, i) => {
      const faulty = toolReply(responses.get(10 + 2 * i)).payload;
      expect(faulty['verdict'], `${p.id} faulty`).toBe('VIOLATION');
      const receipt = faulty['receipt'] as Record<string, unknown>;
      expect(receipt['truncated']).toBe(false);
      expect(receipt['boundHit']).toBe('NONE');
      expect(receipt['maxDepth']).toBe(15);
      expect(receipt['exploredStates']).toBeGreaterThan(0);
      expect(receipt['depthReached']).toBeGreaterThan(0);
      expect((faulty['blame'] as { entries: unknown[] }).entries.length).toBeGreaterThan(0);

      // Independent proof: replay the reported inputs through the reference scan evaluator.
      const steps = faulty['counterexample'] as CounterexampleStep[];
      expect(steps.length).toBe(receipt['counterexampleLength']);
      const circuit = parseIlToCircuit(p.faultyIl);
      if (!circuit.ok) throw new Error('faulty IL must parse');
      const replay = replayTrace(circuit.program, steps.map((s) => s.input));
      const last = replay[replay.length - 1];
      expect(last).toBeDefined();
      if (last !== undefined) expect(evaluateInvariant(circuit.invariant, last.state)).toBe(false);

      const fixed = toolReply(responses.get(11 + 2 * i)).payload;
      expect(fixed['verdict'], `${p.id} fixed`).toBe('SAFE');
      const fixedReceipt = fixed['receipt'] as Record<string, unknown>;
      expect(fixedReceipt['truncated']).toBe(false);
      expect(fixed['blame']).toBeNull();
      expect(fixed['counterexample']).toEqual([]);
    });
  });

  it('verify_plc_il is deterministic and reports bad input as a tool error', async () => {
    const presets = await loadPresets();
    const il = presets[2]?.faultyIl ?? '';
    const responses = await exchange([
      initialize,
      call(2, 'verify_plc_il', { il }),
      call(3, 'verify_plc_il', { il }),
      call(4, 'verify_plc_il', { il: 'RUNG a\n  BOGUS x\n' }),
      call(5, 'verify_plc_il', { il, maxDepth: 2, maxStates: 5 }),
      call(6, 'verify_plc_il', { il, maxDepth: -1 }),
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope', arguments: {} } },
    ]);

    expect(toolReply(responses.get(2)).raw).toBe(toolReply(responses.get(3)).raw);

    const parseError = toolReply(responses.get(4));
    expect(parseError.isError).toBe(true);
    expect(parseError.payload['stage']).toBe('parse');
    expect((parseError.payload['errors'] as { line: number }[])[0]?.line).toBe(2);

    // Tight bounds must truncate cleanly instead of claiming a proof.
    const bounded = toolReply(responses.get(5)).payload;
    expect(bounded['verdict']).toBe('BOUNDED_SAFE');
    expect((bounded['receipt'] as Record<string, unknown>)['truncated']).toBe(true);

    expect(toolReply(responses.get(6)).isError).toBe(true);
    expect(responses.get(7)?.error?.code).toBe(-32602);
  });

  it('fmea_sweep_il returns the stuck-at-0 / stuck-at-1 matrix', async () => {
    const presets = await loadPresets();
    const estop = presets[2];
    expect(estop?.id).toBe('estop-timer-trap');
    const responses = await exchange([initialize, call(2, 'fmea_sweep_il', { il: estop?.fixedIl ?? '' })]);
    const fmea = toolReply(responses.get(2)).payload;
    expect(fmea['ok']).toBe(true);

    type Row = { input: string; stuck: number; verdict: string; wiringGuidance: string; counterexample: unknown[] | null };
    const matrix = fmea['matrix'] as Row[];
    expect(matrix.map((r) => `${r.input}:${String(r.stuck)}`)).toEqual([
      'Start_PB:0', 'Start_PB:1', 'Stop_PB:0', 'Stop_PB:1', 'E_Stop:0', 'E_Stop:1',
    ]);
    expect(fmea['cases']).toBe(6);
    expect(fmea['violations']).toBe(matrix.filter((r) => r.verdict === 'VIOLATION').length);

    // An E-stop that reads released while actually pressed must defeat the e-stop invariant.
    const estopOpen = matrix.find((r) => r.input === 'E_Stop' && r.stuck === 0);
    expect(estopOpen?.verdict).toBe('VIOLATION');
    expect(estopOpen?.counterexample?.length).toBeGreaterThan(0);
    expect(estopOpen?.wiringGuidance).toContain('normally-closed');
    for (const row of matrix) {
      expect(row.counterexample === null).toBe(row.verdict !== 'VIOLATION');
    }
  });
});
