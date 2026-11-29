/**
 * Receipt_Formatter: pure construction, JSON/Markdown serialization, and parsing of the exported
 * Verification_Receipt. No DOM, no clock, no randomness, and no export timestamp: formatting the
 * same receipt twice always yields identical text.
 *
 * Requirements: 17.3, 17.4, 17.5, 17.6, 17.7, 17.8, 17.9, 17.10, 17.11, 17.12, 17.13
 */

import type { Bit, InputVector } from '../plc/index';
import type { Preset } from '../presets/index';
import type { BoundHit, Verdict } from '../verifier/index';
import type { ProofDelta, ReplayOutcome, VariantSummary } from './proofDelta';
import type { FuzzTelemetry, StoredVerificationResult, Variant } from './session';

export interface ExportedFuzz {
  readonly seed: number;
  readonly runs: number;
  readonly initialLength: number;
  readonly shrunkLength: number;
}

export interface ExportedReceipt {
  readonly schemaVersion: 1;
  readonly presetId: string;
  readonly presetTitle: string;
  readonly variant: Variant;
  readonly circuitDigest: string;
  readonly verdict: Verdict;
  readonly invariant: string;
  readonly exploredStates: number;
  readonly depthReached: number;
  readonly maxDepth: number;
  readonly maxStates: number;
  readonly boundHit: BoundHit;
  readonly truncated: boolean;
  readonly counterexampleLength: number;
  readonly elapsedMs: number;
  readonly counterexample: readonly InputVector[];
  readonly blameSummary: string;
  readonly fuzz?: ExportedFuzz;
  readonly proofDelta?: ProofDelta;
}

// ---------------------------------------------------------------------------
// Build (Requirements 17.3 - 17.6)
// ---------------------------------------------------------------------------

/** Fuzz_Telemetry statuses that count as "finished" (Requirement 17.5). */
function isFinishedFuzz(telemetry: FuzzTelemetry): boolean {
  return telemetry.status === 'VIOLATION_FOUND' || telemetry.status === 'NO_VIOLATION_FOUND';
}

export function buildExportedReceipt(
  preset: Preset,
  variant: Variant,
  result: StoredVerificationResult,
  fuzzTelemetry?: FuzzTelemetry,
  proofDelta?: ProofDelta,
): ExportedReceipt {
  const { receipt } = result;
  const base: ExportedReceipt = {
    schemaVersion: 1,
    presetId: preset.meta.id,
    presetTitle: preset.meta.title,
    variant,
    circuitDigest: receipt.circuitDigest,
    verdict: receipt.verdict,
    invariant: receipt.invariant,
    exploredStates: receipt.exploredStates,
    depthReached: receipt.depthReached,
    maxDepth: receipt.maxDepth,
    maxStates: receipt.maxStates,
    boundHit: receipt.boundHit,
    truncated: receipt.truncated,
    counterexampleLength: receipt.counterexampleLength,
    elapsedMs: receipt.elapsedMs,
    counterexample: result.trace.map((step) => step.input),
    blameSummary: result.blame?.summary ?? '',
  };
  const fuzz: ExportedFuzz | undefined =
    fuzzTelemetry !== undefined && isFinishedFuzz(fuzzTelemetry)
      ? {
          seed: fuzzTelemetry.seed,
          runs: fuzzTelemetry.runs ?? 0,
          initialLength: fuzzTelemetry.initialLength ?? 0,
          shrunkLength: fuzzTelemetry.shrunkLength ?? 0,
        }
      : undefined;
  return {
    ...base,
    ...(fuzz !== undefined ? { fuzz } : {}),
    ...(proofDelta !== undefined ? { proofDelta } : {}),
  };
}

// ---------------------------------------------------------------------------
// JSON (Requirements 17.7, 17.9)
// ---------------------------------------------------------------------------

type JsonObject = { [key: string]: unknown };

function orderedVector(vector: InputVector): JsonObject {
  const out: JsonObject = {};
  for (const tag of Object.keys(vector).sort()) {
    out[tag] = vector[tag];
  }
  return out;
}

function orderedSummary(s: VariantSummary): JsonObject {
  return {
    verdict: s.verdict,
    circuitDigest: s.circuitDigest,
    exploredStates: s.exploredStates,
    depthReached: s.depthReached,
    maxDepth: s.maxDepth,
    maxStates: s.maxStates,
    boundHit: s.boundHit,
    counterexampleLength: s.counterexampleLength,
  };
}

function orderedReplay(r: ReplayOutcome): JsonObject {
  return r.kind === 'HOLDS'
    ? { kind: 'HOLDS', cycles: r.cycles }
    : { kind: 'VIOLATED', atCycle: r.atCycle };
}

function orderedProofDelta(d: ProofDelta): JsonObject {
  return {
    faulty: orderedSummary(d.faulty),
    fixed: orderedSummary(d.fixed),
    replay: orderedReplay(d.replay),
    fixHolds: d.fixHolds,
  };
}

function orderedReceipt(r: ExportedReceipt): JsonObject {
  const out: JsonObject = {
    schemaVersion: r.schemaVersion,
    presetId: r.presetId,
    presetTitle: r.presetTitle,
    variant: r.variant,
    circuitDigest: r.circuitDigest,
    verdict: r.verdict,
    invariant: r.invariant,
    exploredStates: r.exploredStates,
    depthReached: r.depthReached,
    maxDepth: r.maxDepth,
    maxStates: r.maxStates,
    boundHit: r.boundHit,
    truncated: r.truncated,
    counterexampleLength: r.counterexampleLength,
    elapsedMs: r.elapsedMs,
    counterexample: r.counterexample.map(orderedVector),
    blameSummary: r.blameSummary,
  };
  if (r.fuzz !== undefined) {
    out['fuzz'] = {
      seed: r.fuzz.seed,
      runs: r.fuzz.runs,
      initialLength: r.fuzz.initialLength,
      shrunkLength: r.fuzz.shrunkLength,
    };
  }
  if (r.proofDelta !== undefined) {
    out['proofDelta'] = orderedProofDelta(r.proofDelta);
  }
  return out;
}

/** Fixed key order, 2-space indentation, single trailing newline (Requirement 17.7). */
export function formatReceiptJson(receipt: ExportedReceipt): string {
  return JSON.stringify(orderedReceipt(receipt), null, 2) + '\n';
}

// ---------------------------------------------------------------------------
// Parse (Requirements 17.9, 17.10, 17.11)
// ---------------------------------------------------------------------------

class ReceiptFieldError extends Error {}

function fail(path: string, expected: string): never {
  throw new ReceiptFieldError(`Invalid receipt field "${path}": expected ${expected}`);
}

function readObject(value: unknown, path: string): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail(path, 'an object');
  }
  return value as JsonObject;
}

function readString(obj: JsonObject, key: string, path: string): string {
  const v = obj[key];
  return typeof v === 'string' ? v : fail(`${path}${key}`, 'a string');
}

function readBoolean(obj: JsonObject, key: string, path: string): boolean {
  const v = obj[key];
  return typeof v === 'boolean' ? v : fail(`${path}${key}`, 'a boolean');
}

function readNumber(obj: JsonObject, key: string, path: string): number {
  const v = obj[key];
  return typeof v === 'number' && Number.isFinite(v) && v >= 0
    ? v
    : fail(`${path}${key}`, 'a finite non-negative number');
}

function readEnum<T extends string>(
  obj: JsonObject,
  key: string,
  path: string,
  allowed: readonly T[],
): T {
  const v = obj[key];
  const match = allowed.find((a) => a === v);
  return match !== undefined ? match : fail(`${path}${key}`, `one of ${allowed.join(', ')}`);
}

const VARIANTS: readonly Variant[] = ['FAULTY', 'FIXED'];
const VERDICTS: readonly Verdict[] = ['SAFE', 'VIOLATION', 'BOUNDED_SAFE'];
const BOUND_HITS: readonly BoundHit[] = ['NONE', 'MAX_DEPTH', 'MAX_STATES'];

function readVector(value: unknown, path: string): InputVector {
  const obj = readObject(value, path);
  const out: Record<string, Bit> = {};
  for (const tag of Object.keys(obj)) {
    const bit = obj[tag];
    if (bit !== 0 && bit !== 1) {
      return fail(`${path}.${tag}`, '0 or 1');
    }
    out[tag] = bit;
  }
  return out;
}

function readCounterexample(obj: JsonObject): readonly InputVector[] {
  const v = obj['counterexample'];
  if (!Array.isArray(v)) {
    return fail('counterexample', 'an array');
  }
  return v.map((item: unknown, i: number) => readVector(item, `counterexample[${i}]`));
}

function readFuzz(value: unknown): ExportedFuzz {
  const obj = readObject(value, 'fuzz');
  return {
    seed: readNumber(obj, 'seed', 'fuzz.'),
    runs: readNumber(obj, 'runs', 'fuzz.'),
    initialLength: readNumber(obj, 'initialLength', 'fuzz.'),
    shrunkLength: readNumber(obj, 'shrunkLength', 'fuzz.'),
  };
}

function readSummary(value: unknown, path: string): VariantSummary {
  const obj = readObject(value, path);
  const p = `${path}.`;
  return {
    verdict: readEnum(obj, 'verdict', p, VERDICTS),
    circuitDigest: readString(obj, 'circuitDigest', p),
    exploredStates: readNumber(obj, 'exploredStates', p),
    depthReached: readNumber(obj, 'depthReached', p),
    maxDepth: readNumber(obj, 'maxDepth', p),
    maxStates: readNumber(obj, 'maxStates', p),
    boundHit: readEnum(obj, 'boundHit', p, BOUND_HITS),
    counterexampleLength: readNumber(obj, 'counterexampleLength', p),
  };
}

function readReplay(value: unknown): ReplayOutcome {
  const obj = readObject(value, 'proofDelta.replay');
  const kind = readEnum(obj, 'kind', 'proofDelta.replay.', ['HOLDS', 'VIOLATED'] as const);
  return kind === 'HOLDS'
    ? { kind, cycles: readNumber(obj, 'cycles', 'proofDelta.replay.') }
    : { kind, atCycle: readNumber(obj, 'atCycle', 'proofDelta.replay.') };
}

function readProofDelta(value: unknown): ProofDelta {
  const obj = readObject(value, 'proofDelta');
  return {
    faulty: readSummary(obj['faulty'], 'proofDelta.faulty'),
    fixed: readSummary(obj['fixed'], 'proofDelta.fixed'),
    replay: readReplay(obj['replay']),
    fixHolds: readBoolean(obj, 'fixHolds', 'proofDelta.'),
  };
}

function readReceipt(root: unknown): ExportedReceipt {
  const obj = readObject(root, 'receipt');
  if (obj['schemaVersion'] !== 1) {
    return fail('schemaVersion', '1');
  }
  const presetId = readString(obj, 'presetId', '');
  const presetTitle = readString(obj, 'presetTitle', '');
  const variant = readEnum(obj, 'variant', '', VARIANTS);
  const circuitDigest = readString(obj, 'circuitDigest', '');
  const verdict = readEnum(obj, 'verdict', '', VERDICTS);
  const invariant = readString(obj, 'invariant', '');
  const exploredStates = readNumber(obj, 'exploredStates', '');
  const depthReached = readNumber(obj, 'depthReached', '');
  const maxDepth = readNumber(obj, 'maxDepth', '');
  const maxStates = readNumber(obj, 'maxStates', '');
  const boundHit = readEnum(obj, 'boundHit', '', BOUND_HITS);
  const truncated = readBoolean(obj, 'truncated', '');
  const counterexampleLength = readNumber(obj, 'counterexampleLength', '');
  const elapsedMs = readNumber(obj, 'elapsedMs', '');
  const counterexample = readCounterexample(obj);
  const blameSummary = readString(obj, 'blameSummary', '');
  const fuzzRaw = obj['fuzz'];
  const deltaRaw = obj['proofDelta'];
  return {
    schemaVersion: 1,
    presetId,
    presetTitle,
    variant,
    circuitDigest,
    verdict,
    invariant,
    exploredStates,
    depthReached,
    maxDepth,
    maxStates,
    boundHit,
    truncated,
    counterexampleLength,
    elapsedMs,
    counterexample,
    blameSummary,
    ...(fuzzRaw !== undefined ? { fuzz: readFuzz(fuzzRaw) } : {}),
    ...(deltaRaw !== undefined ? { proofDelta: readProofDelta(deltaRaw) } : {}),
  };
}

/** Never throws; returns an error naming the first invalid field (Requirement 17.11). */
export function parseReceiptJson(
  text: string,
): { ok: true; receipt: ExportedReceipt } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'Receipt is not valid JSON' };
  }
  try {
    return { ok: true, receipt: readReceipt(parsed) };
  } catch (e) {
    if (e instanceof ReceiptFieldError) {
      return { ok: false, error: e.message };
    }
    return { ok: false, error: 'Receipt could not be read' };
  }
}

// ---------------------------------------------------------------------------
// Markdown (Requirement 17.8)
// ---------------------------------------------------------------------------

function cell(value: string | number | boolean): string {
  return String(value).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function row(cells: readonly (string | number | boolean)[]): string {
  return `| ${cells.map(cell).join(' | ')} |`;
}

function summaryRows(prefix: string, s: VariantSummary): [string, string | number][] {
  return [
    [`${prefix}.verdict`, s.verdict],
    [`${prefix}.circuitDigest`, s.circuitDigest],
    [`${prefix}.exploredStates`, s.exploredStates],
    [`${prefix}.depthReached`, s.depthReached],
    [`${prefix}.maxDepth`, s.maxDepth],
    [`${prefix}.maxStates`, s.maxStates],
    [`${prefix}.boundHit`, s.boundHit],
    [`${prefix}.counterexampleLength`, s.counterexampleLength],
  ];
}

function fieldRows(r: ExportedReceipt): [string, string | number | boolean][] {
  const rows: [string, string | number | boolean][] = [
    ['schemaVersion', r.schemaVersion],
    ['presetId', r.presetId],
    ['presetTitle', r.presetTitle],
    ['variant', r.variant],
    ['circuitDigest', r.circuitDigest],
    ['verdict', r.verdict],
    ['invariant', r.invariant],
    ['exploredStates', r.exploredStates],
    ['depthReached', r.depthReached],
    ['maxDepth', r.maxDepth],
    ['maxStates', r.maxStates],
    ['boundHit', r.boundHit],
    ['truncated', r.truncated],
    ['counterexampleLength', r.counterexampleLength],
    ['elapsedMs', r.elapsedMs],
  ];
  if (r.fuzz !== undefined) {
    rows.push(
      ['fuzz.seed', r.fuzz.seed],
      ['fuzz.runs', r.fuzz.runs],
      ['fuzz.initialLength', r.fuzz.initialLength],
      ['fuzz.shrunkLength', r.fuzz.shrunkLength],
    );
  }
  if (r.proofDelta !== undefined) {
    const d = r.proofDelta;
    rows.push(...summaryRows('proofDelta.faulty', d.faulty));
    rows.push(...summaryRows('proofDelta.fixed', d.fixed));
    rows.push(['proofDelta.replay.kind', d.replay.kind]);
    rows.push(
      d.replay.kind === 'HOLDS'
        ? ['proofDelta.replay.cycles', d.replay.cycles]
        : ['proofDelta.replay.atCycle', d.replay.atCycle],
    );
    rows.push(['proofDelta.fixHolds', d.fixHolds]);
  }
  return rows;
}

export function formatReceiptMarkdown(receipt: ExportedReceipt): string {
  const lines: string[] = [];
  lines.push(`# ${receipt.presetTitle} (${receipt.variant})`, '');
  lines.push('| Field | Value |', '| --- | --- |');
  for (const [field, value] of fieldRows(receipt)) {
    lines.push(row([field, value]));
  }
  lines.push('', '## Counterexample', '');
  const tags = Array.from(new Set(receipt.counterexample.flatMap((v) => Object.keys(v)))).sort();
  lines.push(row(['Cycle', ...tags]));
  lines.push(row(['---', ...tags.map(() => '---')]));
  receipt.counterexample.forEach((vector, i) => {
    lines.push(row([i + 1, ...tags.map((t) => (t in vector ? String(vector[t]) : ''))]));
  });
  lines.push('', '## Blame summary', '', receipt.blameSummary);
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// File naming (Requirement 17.13)
// ---------------------------------------------------------------------------

export function receiptFileBaseName(receipt: ExportedReceipt): string {
  return `rungscope-receipt-${receipt.presetId}-${receipt.variant.toLowerCase()}-${receipt.circuitDigest.slice(0, 12)}`;
}
