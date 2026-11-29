/**
 * Property tests for the Receipt_Formatter (`src/ui/receiptFormatter.ts`) and the export gate
 * `isExportDisabled` (`src/ui/session.ts`).
 *
 * Tasks 20.3 - 20.9 append their properties below the shared arbitraries.
 */

import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { PRESET_REGISTRY } from '../../src/presets/index';
import type { Preset } from '../../src/presets/index';
import { fuzzProgram, replayTrace, verifyProgramBFS } from '../../src/verifier/index';
import type { BoundHit, Clock, Verdict, VerificationReceipt } from '../../src/verifier/index';
import type { ProofDelta, ReplayOutcome, VariantSummary } from '../../src/ui/proofDelta';
import {
  buildExportedReceipt,
  formatReceiptJson,
  formatReceiptMarkdown,
  parseReceiptJson,
  receiptFileBaseName,
} from '../../src/ui/receiptFormatter';
import type { ExportedReceipt } from '../../src/ui/receiptFormatter';
import {
  SessionController,
  createInitialSessionState,
  isExportDisabled,
  resultKey,
} from '../../src/ui/session';
import type {
  FuzzPort,
  FuzzPortHandlers,
  FuzzRequestEnvelope,
  FuzzStatus,
  FuzzTelemetry,
  SessionCommand,
  SessionState,
  StoredVerificationResult,
  Variant,
} from '../../src/ui/session';
import { inputSequenceArbitrary } from '../arbitraries';

const SEED = 2054;
const NUM_RUNS = 100;

// ---------------------------------------------------------------------------
// Shared arbitraries (tasks 20.3 - 20.9 reuse these)
// ---------------------------------------------------------------------------

const variantArb: fc.Arbitrary<Variant> = fc.constantFrom<Variant>('FAULTY', 'FIXED');
const verdictArb: fc.Arbitrary<Verdict> = fc.constantFrom<Verdict>(
  'SAFE',
  'VIOLATION',
  'BOUNDED_SAFE',
);
const boundHitArb: fc.Arbitrary<BoundHit> = fc.constantFrom<BoundHit>(
  'NONE',
  'MAX_DEPTH',
  'MAX_STATES',
);
const fuzzStatusArb: fc.Arbitrary<FuzzStatus> = fc.constantFrom<FuzzStatus>(
  'IDLE',
  'RUNNING',
  'VIOLATION_FOUND',
  'NO_VIOLATION_FOUND',
  'ERROR',
);

const digestArb: fc.Arbitrary<string> = fc.string({
  unit: fc.constantFrom(...'0123456789abcdef'.split('')),
  minLength: 64,
  maxLength: 64,
});

const verificationReceiptArb: fc.Arbitrary<VerificationReceipt> = fc.record({
  verdict: verdictArb,
  circuitDigest: digestArb,
  invariant: fc.string(),
  exploredStates: fc.nat({ max: 10000 }),
  depthReached: fc.nat({ max: 15 }),
  elapsedMs: fc.nat({ max: 1000 }),
  maxDepth: fc.nat({ max: 100 }),
  maxStates: fc.integer({ min: 1, max: 100000 }),
  boundHit: boundHitArb,
  truncated: fc.boolean(),
  counterexampleLength: fc.nat({ max: 15 }),
});

/** A registry Preset whose id and title are replaced by generated text. */
const presetArb: fc.Arbitrary<Preset> = fc
  .tuple(fc.constantFrom(...PRESET_REGISTRY), fc.string({ minLength: 1 }), fc.string())
  .map(([base, id, title]) => ({ ...base, meta: { ...base.meta, id, title } }));

/** A stored result whose trace is a real replay of `preset`'s faulty program. */
function storedResultArb(preset: Preset): fc.Arbitrary<StoredVerificationResult> {
  return fc
    .tuple(
      verificationReceiptArb,
      inputSequenceArbitrary(preset.faulty, 0, 6),
      fc.option(fc.string(), { nil: undefined }),
    )
    .map(([receipt, inputs, blameSummary]) => ({
      receipt,
      trace: replayTrace(preset.faulty, inputs),
      ...(blameSummary !== undefined ? { blame: { entries: [], summary: blameSummary } } : {}),
    }));
}

const fuzzTelemetryArb: fc.Arbitrary<FuzzTelemetry> = fc.record(
  {
    status: fuzzStatusArb,
    seed: fc.nat({ max: 1_000_000 }),
    plannedRuns: fc.nat({ max: 1000 }),
    elapsedMs: fc.nat({ max: 5000 }),
    runs: fc.nat({ max: 1000 }),
    initialLength: fc.nat({ max: 100 }),
    shrunkLength: fc.nat({ max: 100 }),
  },
  { requiredKeys: ['status', 'seed', 'plannedRuns', 'elapsedMs'] },
);

const variantSummaryArb: fc.Arbitrary<VariantSummary> = fc.record({
  verdict: verdictArb,
  circuitDigest: digestArb,
  exploredStates: fc.nat({ max: 10000 }),
  depthReached: fc.nat({ max: 15 }),
  maxDepth: fc.nat({ max: 100 }),
  maxStates: fc.integer({ min: 1, max: 100000 }),
  boundHit: boundHitArb,
  counterexampleLength: fc.nat({ max: 15 }),
});

const replayOutcomeArb: fc.Arbitrary<ReplayOutcome> = fc.oneof(
  fc.nat({ max: 15 }).map((cycles): ReplayOutcome => ({ kind: 'HOLDS', cycles })),
  fc.nat({ max: 15 }).map((atCycle): ReplayOutcome => ({ kind: 'VIOLATED', atCycle })),
);

const proofDeltaArb: fc.Arbitrary<ProofDelta> = fc.record({
  faulty: variantSummaryArb,
  fixed: variantSummaryArb,
  replay: replayOutcomeArb,
  fixHolds: fc.boolean(),
});

/** Preset, Variant, stored result, and the optional telemetry and Proof_Delta arguments. */
const buildInputsArb: fc.Arbitrary<{
  preset: Preset;
  variant: Variant;
  result: StoredVerificationResult;
  fuzz: FuzzTelemetry | undefined;
  delta: ProofDelta | undefined;
}> = presetArb.chain((preset) =>
  fc.record({
    preset: fc.constant(preset),
    variant: variantArb,
    result: storedResultArb(preset),
    fuzz: fc.option(fuzzTelemetryArb, { nil: undefined }),
    delta: fc.option(proofDeltaArb, { nil: undefined }),
  }),
);

// ---------------------------------------------------------------------------
// Property 54
// ---------------------------------------------------------------------------

const CORE_KEYS: readonly string[] = [
  'schemaVersion',
  'presetId',
  'presetTitle',
  'variant',
  'circuitDigest',
  'verdict',
  'invariant',
  'exploredStates',
  'depthReached',
  'maxDepth',
  'maxStates',
  'boundHit',
  'truncated',
  'counterexampleLength',
  'elapsedMs',
  'counterexample',
  'blameSummary',
];

describe('Property 54: Export enablement and receipt shape', () => {
  /**
   * Feature: instrument-ui, Property 54: Export enablement and receipt shape
   *
   * **Validates: Requirements 17.2**
   */
  it('Export_Buttons are enabled exactly when the active preset and Variant have a stored result', () => {
    const stateArb: fc.Arbitrary<SessionState> = fc
      .record({
        presetIndex: fc.integer({ min: -1, max: PRESET_REGISTRY.length }),
        variant: variantArb,
        stored: fc.array(
          fc.record({
            presetIndex: fc.nat({ max: PRESET_REGISTRY.length - 1 }),
            variant: variantArb,
          }),
          { maxLength: PRESET_REGISTRY.length * 2 },
        ),
        receipt: verificationReceiptArb,
      })
      .map(({ presetIndex, variant, stored, receipt }) => {
        const results = new Map<string, StoredVerificationResult>();
        for (const entry of stored) {
          const preset = PRESET_REGISTRY[entry.presetIndex];
          if (preset !== undefined) {
            results.set(resultKey(preset.meta.id, entry.variant), { receipt, trace: [] });
          }
        }
        return {
          ...createInitialSessionState(PRESET_REGISTRY),
          presetIndex,
          variant,
          results,
        };
      });

    fc.assert(
      fc.property(stateArb, (state) => {
        const preset = PRESET_REGISTRY[state.presetIndex];
        const hasResult = preset !== undefined && state.results.has(resultKey(preset.meta.id, state.variant));
        expect(isExportDisabled(state, PRESET_REGISTRY)).toBe(!hasResult);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('Export_Buttons are disabled on a fresh session and enabled after storing the active result', () => {
    const initial = createInitialSessionState(PRESET_REGISTRY);
    expect(isExportDisabled(initial, PRESET_REGISTRY)).toBe(true);

    const preset = PRESET_REGISTRY[0];
    if (preset === undefined) throw new Error('empty preset registry');
    const run = verifyProgramBFS(preset.faulty, preset.invariant);
    if (!run.ok) throw new Error('preset failed validation');
    const withResult: SessionState = {
      ...initial,
      results: new Map([[resultKey(preset.meta.id, 'FAULTY'), run]]),
    };
    expect(isExportDisabled(withResult, PRESET_REGISTRY)).toBe(false);
    expect(isExportDisabled({ ...withResult, variant: 'FIXED' }, PRESET_REGISTRY)).toBe(true);
  });

  /**
   * Feature: instrument-ui, Property 54: Export enablement and receipt shape
   *
   * **Validates: Requirements 17.3, 17.4, 17.5, 17.6**
   */
  it('buildExportedReceipt has the core fields, and fuzz / proofDelta exactly when finished / supplied', () => {
    fc.assert(
      fc.property(buildInputsArb, ({ preset, variant, result, fuzz, delta }) => {
        const exported: ExportedReceipt = buildExportedReceipt(preset, variant, result, fuzz, delta);
        const { receipt } = result;

        // Core fields (Requirement 17.4).
        expect(exported.schemaVersion).toBe(1);
        expect(exported.presetId).toBe(preset.meta.id);
        expect(exported.presetTitle).toBe(preset.meta.title);
        expect(exported.variant).toBe(variant);
        expect(exported.circuitDigest).toBe(receipt.circuitDigest);
        expect(exported.verdict).toBe(receipt.verdict);
        expect(exported.invariant).toBe(receipt.invariant);
        expect(exported.exploredStates).toBe(receipt.exploredStates);
        expect(exported.depthReached).toBe(receipt.depthReached);
        expect(exported.maxDepth).toBe(receipt.maxDepth);
        expect(exported.maxStates).toBe(receipt.maxStates);
        expect(exported.boundHit).toBe(receipt.boundHit);
        expect(exported.truncated).toBe(receipt.truncated);
        expect(exported.counterexampleLength).toBe(receipt.counterexampleLength);
        expect(exported.elapsedMs).toBe(receipt.elapsedMs);
        expect(exported.counterexample).toEqual(result.trace.map((step) => step.input));
        expect(exported.blameSummary).toBe(result.blame?.summary ?? '');

        // Optional fuzz fields: only for a finished run (Requirement 17.5).
        const fuzzFinished =
          fuzz !== undefined &&
          (fuzz.status === 'VIOLATION_FOUND' || fuzz.status === 'NO_VIOLATION_FOUND');
        expect('fuzz' in exported).toBe(fuzzFinished);
        if (fuzz !== undefined && fuzzFinished) {
          expect(exported.fuzz).toEqual({
            seed: fuzz.seed,
            runs: fuzz.runs ?? 0,
            initialLength: fuzz.initialLength ?? 0,
            shrunkLength: fuzz.shrunkLength ?? 0,
          });
        }

        // Optional proofDelta fields: exactly when supplied (Requirement 17.6).
        expect('proofDelta' in exported).toBe(delta !== undefined);
        if (delta !== undefined) {
          expect(exported.proofDelta).toEqual(delta);
        }

        // No keys beyond the core set and the two optional groups; the record is plain JSON.
        const expectedKeys = [
          ...CORE_KEYS,
          ...(fuzzFinished ? ['fuzz'] : []),
          ...(delta !== undefined ? ['proofDelta'] : []),
        ];
        expect(Object.keys(exported).sort()).toEqual([...expectedKeys].sort());
        expect(JSON.parse(JSON.stringify(exported))).toEqual(exported);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 55
// ---------------------------------------------------------------------------

const SUMMARY_KEYS: readonly string[] = [
  'verdict',
  'circuitDigest',
  'exploredStates',
  'depthReached',
  'maxDepth',
  'maxStates',
  'boundHit',
  'counterexampleLength',
];

/** Own enumerable keys of a parsed JSON object, in document order. */
function keysOf(value: unknown): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected a JSON object');
  }
  return Object.keys(value);
}

/** Reads `key` from a parsed JSON object. */
function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) {
    throw new Error('expected a JSON object');
  }
  return Object.entries(value).find(([k]) => k === key)?.[1];
}

describe('Property 55: JSON formatting is exact', () => {
  /**
   * Feature: instrument-ui, Property 55: JSON formatting is exact
   *
   * **Validates: Requirements 17.7**
   */
  it('formatReceiptJson uses a fixed key order, 2-space indentation, and a single trailing newline', () => {
    fc.assert(
      fc.property(buildInputsArb, ({ preset, variant, result, fuzz, delta }) => {
        const exported = buildExportedReceipt(preset, variant, result, fuzz, delta);
        const text = formatReceiptJson(exported);

        // Exactly one trailing newline.
        expect(text.endsWith('\n')).toBe(true);
        expect(text.endsWith('\n\n')).toBe(false);

        // 2-space indentation: identical to the canonical JSON.stringify(_, null, 2) of the
        // parsed document (which also pins the key order the text itself carries), and every
        // line is indented by a multiple of two spaces with no tabs.
        const parsed: unknown = JSON.parse(text);
        expect(text).toBe(JSON.stringify(parsed, null, 2) + '\n');
        const lines = text.slice(0, -1).split('\n');
        for (const line of lines) {
          const indent = line.length - line.trimStart().length;
          expect(line.slice(0, indent)).toBe(' '.repeat(indent));
          expect(indent % 2).toBe(0);
        }
        expect(lines[0]).toBe('{');
        expect(lines[lines.length - 1]).toBe('}');

        // Fixed top-level key order: core fields, then fuzz, then proofDelta.
        const fuzzFinished = 'fuzz' in exported;
        expect(keysOf(parsed)).toEqual([
          ...CORE_KEYS,
          ...(fuzzFinished ? ['fuzz'] : []),
          ...(delta !== undefined ? ['proofDelta'] : []),
        ]);

        // Fixed nested key orders.
        if (fuzzFinished) {
          expect(keysOf(field(parsed, 'fuzz'))).toEqual([
            'seed',
            'runs',
            'initialLength',
            'shrunkLength',
          ]);
        }
        if (delta !== undefined) {
          const pd = field(parsed, 'proofDelta');
          expect(keysOf(pd)).toEqual(['faulty', 'fixed', 'replay', 'fixHolds']);
          expect(keysOf(field(pd, 'faulty'))).toEqual(SUMMARY_KEYS);
          expect(keysOf(field(pd, 'fixed'))).toEqual(SUMMARY_KEYS);
          expect(keysOf(field(pd, 'replay'))).toEqual(
            delta.replay.kind === 'HOLDS' ? ['kind', 'cycles'] : ['kind', 'atCycle'],
          );
        }

        // Counterexample vectors list their input tags in sorted order.
        const counterexample = field(parsed, 'counterexample');
        if (!Array.isArray(counterexample)) throw new Error('counterexample is not an array');
        for (const vector of counterexample) {
          const tags = keysOf(vector);
          expect(tags).toEqual([...tags].sort());
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * Feature: instrument-ui, Property 55: JSON formatting is exact
   *
   * **Validates: Requirements 17.7**
   */
  it('the output does not depend on the insertion order of the receipt object keys', () => {
    fc.assert(
      fc.property(buildInputsArb, ({ preset, variant, result, fuzz, delta }) => {
        const exported = buildExportedReceipt(preset, variant, result, fuzz, delta);
        const reversed = Object.fromEntries(Object.entries(exported).reverse()) as unknown as ExportedReceipt;
        expect(formatReceiptJson(reversed)).toBe(formatReceiptJson(exported));
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('formats a minimal receipt as the exact expected text', () => {
    const exported: ExportedReceipt = {
      schemaVersion: 1,
      presetId: 'p',
      presetTitle: 'T',
      variant: 'FAULTY',
      circuitDigest: 'ab',
      verdict: 'VIOLATION',
      invariant: 'inv',
      exploredStates: 3,
      depthReached: 2,
      maxDepth: 10,
      maxStates: 100,
      boundHit: 'NONE',
      truncated: false,
      counterexampleLength: 1,
      elapsedMs: 4,
      counterexample: [{ b: 1, a: 0 }],
      blameSummary: 'x',
    };
    expect(formatReceiptJson(exported)).toBe(
      [
        '{',
        '  "schemaVersion": 1,',
        '  "presetId": "p",',
        '  "presetTitle": "T",',
        '  "variant": "FAULTY",',
        '  "circuitDigest": "ab",',
        '  "verdict": "VIOLATION",',
        '  "invariant": "inv",',
        '  "exploredStates": 3,',
        '  "depthReached": 2,',
        '  "maxDepth": 10,',
        '  "maxStates": 100,',
        '  "boundHit": "NONE",',
        '  "truncated": false,',
        '  "counterexampleLength": 1,',
        '  "elapsedMs": 4,',
        '  "counterexample": [',
        '    {',
        '      "a": 0,',
        '      "b": 1',
        '    }',
        '  ],',
        '  "blameSummary": "x"',
        '}',
        '',
      ].join('\n'),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 56
// ---------------------------------------------------------------------------

/** Splits a Markdown table row on unescaped pipes and removes the cell escapes (`\\`, `\|`). */
function parseRow(line: string): string[] {
  expect(line.startsWith('| ')).toBe(true);
  expect(line.endsWith(' |')).toBe(true);
  const inner = line.slice(2, -2);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner.charAt(i);
    if (ch === '\\') {
      current += inner.charAt(i + 1);
      i++;
    } else if (ch === '|') {
      cells.push(current.slice(0, -1)); // drop the space before the separator
      current = '';
      i++; // skip the space after the separator
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

/** The `[name, value]` pairs the field table must list, in order (Requirement 17.8). */
function expectedFieldRows(r: ExportedReceipt): [string, string][] {
  const rows: [string, string][] = [
    ['schemaVersion', String(r.schemaVersion)],
    ['presetId', r.presetId],
    ['presetTitle', r.presetTitle],
    ['variant', r.variant],
    ['circuitDigest', r.circuitDigest],
    ['verdict', r.verdict],
    ['invariant', r.invariant],
    ['exploredStates', String(r.exploredStates)],
    ['depthReached', String(r.depthReached)],
    ['maxDepth', String(r.maxDepth)],
    ['maxStates', String(r.maxStates)],
    ['boundHit', r.boundHit],
    ['truncated', String(r.truncated)],
    ['counterexampleLength', String(r.counterexampleLength)],
    ['elapsedMs', String(r.elapsedMs)],
  ];
  if (r.fuzz !== undefined) {
    rows.push(
      ['fuzz.seed', String(r.fuzz.seed)],
      ['fuzz.runs', String(r.fuzz.runs)],
      ['fuzz.initialLength', String(r.fuzz.initialLength)],
      ['fuzz.shrunkLength', String(r.fuzz.shrunkLength)],
    );
  }
  if (r.proofDelta !== undefined) {
    const d = r.proofDelta;
    for (const [prefix, s] of [
      ['proofDelta.faulty', d.faulty],
      ['proofDelta.fixed', d.fixed],
    ] as const) {
      rows.push(
        [`${prefix}.verdict`, s.verdict],
        [`${prefix}.circuitDigest`, s.circuitDigest],
        [`${prefix}.exploredStates`, String(s.exploredStates)],
        [`${prefix}.depthReached`, String(s.depthReached)],
        [`${prefix}.maxDepth`, String(s.maxDepth)],
        [`${prefix}.maxStates`, String(s.maxStates)],
        [`${prefix}.boundHit`, s.boundHit],
        [`${prefix}.counterexampleLength`, String(s.counterexampleLength)],
      );
    }
    rows.push(['proofDelta.replay.kind', d.replay.kind]);
    rows.push(
      d.replay.kind === 'HOLDS'
        ? ['proofDelta.replay.cycles', String(d.replay.cycles)]
        : ['proofDelta.replay.atCycle', String(d.replay.atCycle)],
    );
    rows.push(['proofDelta.fixHolds', String(d.fixHolds)]);
  }
  return rows;
}

describe('Property 56: Markdown structure is present', () => {
  /**
   * Feature: instrument-ui, Property 56: Markdown structure is present
   *
   * **Validates: Requirements 17.8**
   */
  it('has a heading naming preset and Variant, a field table, a per-cycle counterexample table, and a blame paragraph', () => {
    fc.assert(
      fc.property(buildInputsArb, ({ preset, variant, result, fuzz, delta }) => {
        const exported = buildExportedReceipt(preset, variant, result, fuzz, delta);
        const text = formatReceiptMarkdown(exported);
        expect(text.endsWith('\n')).toBe(true);
        const lines = text.split('\n');

        // Top-level heading naming the preset and the Variant.
        expect(lines[0]).toBe(`# ${exported.presetTitle} (${exported.variant})`);
        expect(lines[1]).toBe('');

        // Field table: header, separator, then one row per field, in order.
        expect(lines[2]).toBe('| Field | Value |');
        expect(lines[3]).toBe('| --- | --- |');
        const expectedFields = expectedFieldRows(exported);
        const fieldLines = lines.slice(4, 4 + expectedFields.length);
        expect(fieldLines.map(parseRow)).toEqual(expectedFields.map(([name, value]) => [name, value]));
        const afterFields = 4 + expectedFields.length;
        expect(lines[afterFields]).toBe('');

        // Counterexample table: one column per input tag, one row per Cycle.
        expect(lines[afterFields + 1]).toBe('## Counterexample');
        expect(lines[afterFields + 2]).toBe('');
        const tags = [...new Set(exported.counterexample.flatMap((v) => Object.keys(v)))].sort();
        const header = lines[afterFields + 3] ?? '';
        expect(parseRow(header)).toEqual(['Cycle', ...tags]);
        const separator = lines[afterFields + 4] ?? '';
        expect(parseRow(separator)).toEqual(['---', ...tags.map(() => '---')]);
        const rowStart = afterFields + 5;
        const rowLines = lines.slice(rowStart, rowStart + exported.counterexample.length);
        expect(rowLines).toHaveLength(exported.counterexample.length);
        rowLines.forEach((line, i) => {
          const vector = exported.counterexample[i];
          if (vector === undefined) throw new Error('missing vector');
          expect(parseRow(line)).toEqual([
            String(i + 1),
            ...tags.map((tag) => (tag in vector ? String(vector[tag]) : '')),
          ]);
        });
        const afterRows = rowStart + exported.counterexample.length;
        expect(lines[afterRows]).toBe('');

        // Blame_Report summary paragraph, last in the document.
        expect(lines[afterRows + 1]).toBe('## Blame summary');
        expect(lines[afterRows + 2]).toBe('');
        expect(lines[afterRows + 3]).toBe(exported.blameSummary);
        expect(lines.slice(afterRows + 4)).toEqual(['']);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('formats a minimal receipt as the exact expected Markdown', () => {
    const exported: ExportedReceipt = {
      schemaVersion: 1,
      presetId: 'p',
      presetTitle: 'Conveyor',
      variant: 'FAULTY',
      circuitDigest: 'ab',
      verdict: 'VIOLATION',
      invariant: 'a|b',
      exploredStates: 3,
      depthReached: 2,
      maxDepth: 10,
      maxStates: 100,
      boundHit: 'NONE',
      truncated: false,
      counterexampleLength: 2,
      elapsedMs: 4,
      counterexample: [
        { b: 1, a: 0 },
        { b: 0, a: 1 },
      ],
      blameSummary: 'Rung 1 caused it.',
    };
    expect(formatReceiptMarkdown(exported)).toBe(
      [
        '# Conveyor (FAULTY)',
        '',
        '| Field | Value |',
        '| --- | --- |',
        '| schemaVersion | 1 |',
        '| presetId | p |',
        '| presetTitle | Conveyor |',
        '| variant | FAULTY |',
        '| circuitDigest | ab |',
        '| verdict | VIOLATION |',
        '| invariant | a\\|b |',
        '| exploredStates | 3 |',
        '| depthReached | 2 |',
        '| maxDepth | 10 |',
        '| maxStates | 100 |',
        '| boundHit | NONE |',
        '| truncated | false |',
        '| counterexampleLength | 2 |',
        '| elapsedMs | 4 |',
        '',
        '## Counterexample',
        '',
        '| Cycle | a | b |',
        '| --- | --- | --- |',
        '| 1 | 0 | 1 |',
        '| 2 | 1 | 0 |',
        '',
        '## Blame summary',
        '',
        'Rung 1 caused it.',
        '',
      ].join('\n'),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 57
// ---------------------------------------------------------------------------

describe('Property 57: Receipt round-trip', () => {
  /**
   * Feature: instrument-ui, Property 57: Receipt round-trip
   *
   * **Validates: Requirements 17.10**
   */
  it('parseReceiptJson(formatReceiptJson(receipt)) returns ok with a receipt deep-equal to the original', () => {
    fc.assert(
      fc.property(buildInputsArb, ({ preset, variant, result, fuzz, delta }) => {
        const exported = buildExportedReceipt(preset, variant, result, fuzz, delta);
        const text = formatReceiptJson(exported);
        const parsed = parseReceiptJson(text);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;

        // Deep equality. `toEqual` is used because fc.record may build null-prototype objects,
        // which `toStrictEqual` rejects on prototype alone. Absent optional groups must stay
        // absent (no `undefined`-valued keys), which the key-list check pins down.
        expect(parsed.receipt).toEqual(exported);
        expect(Object.keys(parsed.receipt)).toEqual(Object.keys(exported));

        // Re-formatting the parsed receipt reproduces the original text byte for byte.
        expect(formatReceiptJson(parsed.receipt)).toBe(text);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('round-trips the minimal receipt with and without the optional groups', () => {
    const base: ExportedReceipt = {
      schemaVersion: 1,
      presetId: 'p',
      presetTitle: 'T',
      variant: 'FIXED',
      circuitDigest: 'ab',
      verdict: 'SAFE',
      invariant: 'inv',
      exploredStates: 0,
      depthReached: 0,
      maxDepth: 10,
      maxStates: 100,
      boundHit: 'NONE',
      truncated: false,
      counterexampleLength: 0,
      elapsedMs: 0,
      counterexample: [],
      blameSummary: '',
    };
    const withFuzz: ExportedReceipt = {
      ...base,
      fuzz: { seed: 42, runs: 5, initialLength: 3, shrunkLength: 1 },
    };
    for (const receipt of [base, withFuzz]) {
      const parsed = parseReceiptJson(formatReceiptJson(receipt));
      expect(parsed).toStrictEqual({ ok: true, receipt });
    }
  });
});

// ---------------------------------------------------------------------------
// Property 58
// ---------------------------------------------------------------------------

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type PathKey = string | number;

const REMOVE: unique symbol = Symbol('remove');

/** Returns a copy of `node` with the value at `path` replaced, or the object key removed. */
function mutateAt(node: Json, path: readonly PathKey[], replacement: Json | typeof REMOVE): Json {
  const [head, ...rest] = path;
  if (head === undefined) {
    if (replacement === REMOVE) throw new Error('cannot remove the root');
    return replacement;
  }
  if (Array.isArray(node)) {
    if (replacement === REMOVE && rest.length === 0) throw new Error('cannot remove an element');
    return node.map((child, i) =>
      i !== head ? child : rest.length === 0 ? (replacement as Json) : mutateAt(child, rest, replacement),
    );
  }
  if (typeof node === 'object' && node !== null) {
    const out: { [key: string]: Json } = {};
    for (const [k, child] of Object.entries(node)) {
      if (k !== head) {
        out[k] = child;
      } else if (rest.length > 0) {
        out[k] = mutateAt(child, rest, replacement);
      } else if (replacement !== REMOVE) {
        out[k] = replacement;
      }
    }
    return out;
  }
  throw new Error('path does not exist');
}

/** Every non-root node of the document, with the value found there. */
function collectNodes(node: Json, path: PathKey[] = []): { path: PathKey[]; value: Json }[] {
  const out: { path: PathKey[]; value: Json }[] = [];
  if (Array.isArray(node)) {
    node.forEach((child, i) => {
      out.push({ path: [...path, i], value: child }, ...collectNodes(child, [...path, i]));
    });
  } else if (typeof node === 'object' && node !== null) {
    for (const [k, child] of Object.entries(node)) {
      out.push({ path: [...path, k], value: child }, ...collectNodes(child, [...path, k]));
    }
  }
  return out;
}

/** The field name `parseReceiptJson` reports: `a.b`, `counterexample[0].tag`. */
function fieldName(path: readonly PathKey[]): string {
  return path.reduce<string>(
    (acc, key, i) => (typeof key === 'number' ? `${acc}[${key}]` : i === 0 ? key : `${acc}.${key}`),
    '',
  );
}

/** Keys that are required (their absence is an error); optional groups and tag maps are not. */
function isRequiredObjectKey(path: readonly PathKey[]): boolean {
  const [first] = path;
  if (typeof first !== 'string' || first === 'counterexample') return false;
  if (path.length === 1) return first !== 'fuzz' && first !== 'proofDelta';
  return true;
}

const ENUM_VALUES: Readonly<Record<string, readonly string[]>> = {
  variant: ['FAULTY', 'FIXED'],
  verdict: ['SAFE', 'VIOLATION', 'BOUNDED_SAFE'],
  boundHit: ['NONE', 'MAX_DEPTH', 'MAX_STATES'],
  kind: ['HOLDS', 'VIOLATED'],
};

const jsonNull: fc.Arbitrary<Json> = fc.constant(null);
const jsonArray: fc.Arbitrary<Json> = fc.array(fc.integer(), { maxLength: 3 });
const jsonObject: fc.Arbitrary<Json> = fc.constant({});
const jsonString: fc.Arbitrary<Json> = fc.string();
const jsonInteger: fc.Arbitrary<Json> = fc.integer();
const jsonBoolean: fc.Arbitrary<Json> = fc.boolean();

const notAString: fc.Arbitrary<Json> = fc.oneof(jsonInteger, jsonBoolean, jsonNull, jsonArray, jsonObject);
const notANumber: fc.Arbitrary<Json> = fc.oneof(jsonString, jsonBoolean, jsonNull, jsonArray, jsonObject);
const notABoolean: fc.Arbitrary<Json> = fc.oneof(jsonString, jsonInteger, jsonNull, jsonArray, jsonObject);
const notAnObject: fc.Arbitrary<Json> = fc.oneof(jsonString, jsonInteger, jsonBoolean, jsonNull, jsonArray);
const notAnArray: fc.Arbitrary<Json> = fc.oneof(jsonString, jsonInteger, jsonBoolean, jsonNull, jsonObject);
const negativeNumber: fc.Arbitrary<Json> = fc.integer({ min: -1000, max: -1 });
const notABit: fc.Arbitrary<Json> = fc.oneof(
  fc.integer().filter((n) => n !== 0 && n !== 1),
  jsonString,
  jsonBoolean,
  jsonNull,
  jsonArray,
  jsonObject,
);

/** Values of the wrong type (or outside the allowed set) for the field found at `path`. */
function invalidValueFor(path: readonly PathKey[], original: Json): fc.Arbitrary<Json> {
  const last = path[path.length - 1];
  if (path[0] === 'counterexample') {
    if (path.length === 1) return notAnArray;
    if (path.length === 2) return notAnObject;
    return notABit;
  }
  if (path.length === 1 && last === 'schemaVersion') {
    return fc.oneof(notANumber, fc.integer().filter((n) => n !== 1));
  }
  if (typeof original === 'string') {
    const allowed = typeof last === 'string' ? ENUM_VALUES[last] : undefined;
    return allowed === undefined
      ? notAString
      : fc.oneof(notAString, fc.string().filter((s) => !allowed.includes(s)));
  }
  if (typeof original === 'number') return fc.oneof(notANumber, negativeNumber);
  if (typeof original === 'boolean') return notABoolean;
  return notAnObject;
}

/** A well-formed receipt document that carries both optional groups and every field kind. */
const fullReceiptDocArb: fc.Arbitrary<Json> = buildInputsArb
  .chain((inputs) =>
    fc.record({
      inputs: fc.constant(inputs),
      fuzz: fuzzTelemetryArb.map((t): FuzzTelemetry => ({ ...t, status: 'VIOLATION_FOUND' })),
      delta: proofDeltaArb,
    }),
  )
  .map(({ inputs, fuzz, delta }) => {
    const exported = buildExportedReceipt(inputs.preset, inputs.variant, inputs.result, fuzz, delta);
    const doc: Json = JSON.parse(formatReceiptJson(exported));
    return doc;
  });

/** A document, one of its fields, and the document with that field removed. */
const missingFieldArb = fullReceiptDocArb.chain((doc) =>
  fc.record({
    doc: fc.constant(doc),
    path: fc.constantFrom(
      ...collectNodes(doc)
        .map((node) => node.path)
        .filter(isRequiredObjectKey),
    ),
  }),
);

/** A document, one of its fields, and an invalid replacement value for that field. */
const wrongTypeArb = fullReceiptDocArb.chain((doc) =>
  fc
    .constantFrom(...collectNodes(doc))
    .chain((node) =>
      fc.record({
        doc: fc.constant(doc),
        path: fc.constant(node.path),
        value: invalidValueFor(node.path, node.value),
      }),
    ),
);

function isValidJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

describe('Property 58: Receipt parsing never throws on malformed input', () => {
  /**
   * Feature: instrument-ui, Property 58: Receipt parsing never throws on malformed input
   *
   * **Validates: Requirements 17.11**
   */
  it('returns { ok: false, error } for text that is not valid JSON', () => {
    const truncatedArb = fullReceiptDocArb
      .map((doc) => JSON.stringify(doc, null, 2) + '\n')
      .chain((text) => fc.nat({ max: text.length - 2 }).map((n) => text.slice(0, n)));
    fc.assert(
      fc.property(
        fc.oneof(fc.string().filter((s) => !isValidJson(s)), truncatedArb),
        (text) => {
          const result = parseReceiptJson(text);
          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(typeof result.error).toBe('string');
          expect(result.error.length).toBeGreaterThan(0);
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * Feature: instrument-ui, Property 58: Receipt parsing never throws on malformed input
   *
   * **Validates: Requirements 17.11**
   */
  it('names the missing field when a required field is absent', () => {
    fc.assert(
      fc.property(missingFieldArb, ({ doc, path }) => {
        const text = JSON.stringify(mutateAt(doc, path, REMOVE), null, 2) + '\n';
        const result = parseReceiptJson(text);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error).toContain(`"${fieldName(path)}"`);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * Feature: instrument-ui, Property 58: Receipt parsing never throws on malformed input
   *
   * **Validates: Requirements 17.11**
   */
  it('names the field when it has the wrong type or an out-of-range value', () => {
    fc.assert(
      fc.property(wrongTypeArb, ({ doc, path, value }) => {
        const text = JSON.stringify(mutateAt(doc, path, value), null, 2) + '\n';
        const result = parseReceiptJson(text);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error).toContain(`"${fieldName(path)}"`);
      }),
      { seed: SEED, numRuns: 300 },
    );
  });

  /**
   * Feature: instrument-ui, Property 58: Receipt parsing never throws on malformed input
   *
   * **Validates: Requirements 17.11**
   */
  it('rejects arbitrary JSON that is not a receipt, naming the receipt or schemaVersion', () => {
    const nonObjectRoot = fc
      .jsonValue()
      .filter((v) => typeof v !== 'object' || v === null || Array.isArray(v));
    const objectWithoutVersion = fc
      .dictionary(fc.string(), fc.jsonValue())
      .filter((o) => o['schemaVersion'] !== 1);
    fc.assert(
      fc.property(
        fc.oneof(
          nonObjectRoot.map((v) => ({ text: JSON.stringify(v), field: 'receipt' })),
          objectWithoutVersion.map((v) => ({ text: JSON.stringify(v), field: 'schemaVersion' })),
        ),
        ({ text, field: expectedField }) => {
          const result = parseReceiptJson(text);
          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.error).toContain(`"${expectedField}"`);
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('rejects a numeric field that parses to a non-finite value', () => {
    const base: ExportedReceipt = {
      schemaVersion: 1,
      presetId: 'p',
      presetTitle: 'T',
      variant: 'FIXED',
      circuitDigest: 'ab',
      verdict: 'SAFE',
      invariant: 'inv',
      exploredStates: 0,
      depthReached: 0,
      maxDepth: 10,
      maxStates: 100,
      boundHit: 'NONE',
      truncated: false,
      counterexampleLength: 0,
      elapsedMs: 0,
      counterexample: [],
      blameSummary: '',
    };
    const text = formatReceiptJson(base).replace('"elapsedMs": 0', '"elapsedMs": 1e999');
    const result = parseReceiptJson(text);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('"elapsedMs"');
  });

  it('reports specific errors for the empty string and an empty object', () => {
    const empty = parseReceiptJson('');
    expect(empty.ok).toBe(false);
    const object = parseReceiptJson('{}');
    expect(object.ok).toBe(false);
    if (!object.ok) expect(object.error).toContain('"schemaVersion"');
  });
});

// ---------------------------------------------------------------------------
// Property 59
// ---------------------------------------------------------------------------

/** Every object key and every leaf value (as text) found anywhere in a JSON-shaped value. */
function collectTokens(value: unknown, out: Set<string>): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectTokens(item, out);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      out.add(key);
      collectTokens(child, out);
    }
  } else {
    out.add(String(value));
  }
  return out;
}

/** The same receipt with every free-text field flattened onto one line (Markdown is line-based). */
function singleLine(r: ExportedReceipt): ExportedReceipt {
  const flat = (text: string): string => text.replace(/\n/g, ' ');
  return {
    ...r,
    presetId: flat(r.presetId),
    presetTitle: flat(r.presetTitle),
    invariant: flat(r.invariant),
    blameSummary: flat(r.blameSummary),
  };
}

/** Runs `body` with the clock moved between calls and `Math.random` forbidden. */
function withHostileEnvironment<T>(body: (advanceClock: () => void) => T): T {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, 'random').mockImplementation(() => {
    throw new Error('Receipt_Formatter must not call Math.random');
  });
  try {
    let epoch = 1_000_000;
    return body(() => {
      epoch += 987_654_321;
      vi.setSystemTime(epoch);
    });
  } finally {
    random.mockRestore();
    vi.useRealTimers();
  }
}

describe('Property 59: Receipt formatting is deterministic and timestamp-free', () => {
  /**
   * Feature: instrument-ui, Property 59: Receipt formatting is deterministic and timestamp-free
   *
   * **Validates: Requirements 17.12**
   */
  it('formatting twice yields identical JSON and Markdown, whatever the clock and Math.random do', () => {
    fc.assert(
      fc.property(buildInputsArb, ({ preset, variant, result, fuzz, delta }) => {
        const exported = buildExportedReceipt(preset, variant, result, fuzz, delta);
        const copy = JSON.parse(JSON.stringify(exported)) as ExportedReceipt;
        withHostileEnvironment((advanceClock) => {
          const json1 = formatReceiptJson(exported);
          const markdown1 = formatReceiptMarkdown(exported);
          advanceClock();
          const json2 = formatReceiptJson(exported);
          const markdown2 = formatReceiptMarkdown(exported);
          advanceClock();
          expect(json2).toBe(json1);
          expect(markdown2).toBe(markdown1);
          // An equal receipt built separately formats identically too.
          expect(formatReceiptJson(copy)).toBe(json1);
          expect(formatReceiptMarkdown(copy)).toBe(markdown1);
        });
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * Feature: instrument-ui, Property 59: Receipt formatting is deterministic and timestamp-free
   *
   * **Validates: Requirements 17.12**
   */
  it('the JSON output holds exactly the input receipt: no added field, no added value', () => {
    fc.assert(
      fc.property(buildInputsArb, ({ preset, variant, result, fuzz, delta }) => {
        const exported = buildExportedReceipt(preset, variant, result, fuzz, delta);
        const input: unknown = JSON.parse(JSON.stringify(exported));
        const output: unknown = JSON.parse(formatReceiptJson(exported));
        expect(output).toEqual(input);
        expect(collectTokens(output, new Set())).toEqual(collectTokens(input, new Set()));
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * Feature: instrument-ui, Property 59: Receipt formatting is deterministic and timestamp-free
   *
   * **Validates: Requirements 17.12**
   */
  it('every Markdown cell, heading, and paragraph comes from the input receipt or the fixed layout', () => {
    fc.assert(
      fc.property(buildInputsArb, ({ preset, variant, result, fuzz, delta }) => {
        const exported = singleLine(buildExportedReceipt(preset, variant, result, fuzz, delta));
        const text = formatReceiptMarkdown(exported);

        const allowed = collectTokens(JSON.parse(JSON.stringify(exported)), new Set());
        for (const [name] of expectedFieldRows(exported)) allowed.add(name);
        for (const fixed of ['Field', 'Value', 'Cycle', '---', '']) allowed.add(fixed);
        exported.counterexample.forEach((_, i) => allowed.add(String(i + 1)));

        const marker = '\n## Blame summary\n\n';
        const split = text.indexOf(marker);
        expect(split).toBeGreaterThan(0);
        const head = text.slice(0, split).split('\n');
        expect(text.slice(split + marker.length)).toBe(exported.blameSummary + '\n');

        expect(head[0]).toBe(`# ${exported.presetTitle} (${exported.variant})`);
        for (const line of head.slice(1)) {
          if (line === '' || line === '## Counterexample') continue;
          for (const cellText of parseRow(line)) {
            expect(allowed.has(cellText)).toBe(true);
          }
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('adds no export timestamp: a receipt without time-like text formats without any', () => {
    const base: ExportedReceipt = {
      schemaVersion: 1,
      presetId: 'p',
      presetTitle: 'T',
      variant: 'FAULTY',
      circuitDigest: 'ab',
      verdict: 'VIOLATION',
      invariant: 'inv',
      exploredStates: 3,
      depthReached: 2,
      maxDepth: 10,
      maxStates: 100,
      boundHit: 'NONE',
      truncated: false,
      counterexampleLength: 1,
      elapsedMs: 4,
      counterexample: [{ a: 1 }],
      blameSummary: 'x',
    };
    withHostileEnvironment((advanceClock) => {
      const json = formatReceiptJson(base);
      const markdown = formatReceiptMarkdown(base);
      advanceClock();
      for (const text of [json, markdown]) {
        expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
        expect(text).not.toMatch(/\d{10,}/);
        expect(text.toLowerCase()).not.toMatch(/timestamp|exportedat|generatedat|date/);
      }
      expect(formatReceiptJson(base)).toBe(json);
      expect(formatReceiptMarkdown(base)).toBe(markdown);
    });
  });
});

// ---------------------------------------------------------------------------
// Property 60
// ---------------------------------------------------------------------------

describe('Property 60: Receipt file naming', () => {
  /**
   * Feature: instrument-ui, Property 60: Receipt file naming
   *
   * **Validates: Requirements 17.13**
   */
  it('receiptFileBaseName is rungscope-receipt-<presetId>-<variant lowercased>-<first 12 digest characters>', () => {
    fc.assert(
      fc.property(buildInputsArb, ({ preset, variant, result, fuzz, delta }) => {
        const exported = buildExportedReceipt(preset, variant, result, fuzz, delta);
        expect(exported.circuitDigest).toHaveLength(64);

        const name = receiptFileBaseName(exported);
        expect(name).toBe(
          `rungscope-receipt-${preset.meta.id}-${variant === 'FAULTY' ? 'faulty' : 'fixed'}-${result.receipt.circuitDigest.slice(0, 12)}`,
        );

        // Structure: fixed prefix, then the id, then a lowercase variant and a 12-character digest prefix.
        expect(name.startsWith('rungscope-receipt-')).toBe(true);
        const suffix = `-${variant.toLowerCase()}-${exported.circuitDigest.slice(0, 12)}`;
        expect(name.endsWith(suffix)).toBe(true);
        expect(name.slice('rungscope-receipt-'.length, name.length - suffix.length)).toBe(
          exported.presetId,
        );
        expect(exported.circuitDigest.slice(0, 12)).toHaveLength(12);

        // Pure: depends only on the receipt, so repeated calls agree.
        expect(receiptFileBaseName(exported)).toBe(name);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('names a concrete receipt exactly', () => {
    const exported: ExportedReceipt = {
      schemaVersion: 1,
      presetId: 'conveyor-jam',
      presetTitle: 'Conveyor',
      variant: 'FIXED',
      circuitDigest: '0123456789abcdef'.repeat(4),
      verdict: 'SAFE',
      invariant: 'inv',
      exploredStates: 0,
      depthReached: 0,
      maxDepth: 10,
      maxStates: 100,
      boundHit: 'NONE',
      truncated: false,
      counterexampleLength: 0,
      elapsedMs: 0,
      counterexample: [],
      blameSummary: '',
    };
    expect(receiptFileBaseName(exported)).toBe('rungscope-receipt-conveyor-jam-fixed-0123456789ab');
    expect(receiptFileBaseName({ ...exported, variant: 'FAULTY' })).toBe(
      'rungscope-receipt-conveyor-jam-faulty-0123456789ab',
    );
  });
});

// ---------------------------------------------------------------------------
// Property 61
// ---------------------------------------------------------------------------

/** A clock that never moves, so fuzz `elapsedMs` telemetry is the same in both controllers. */
class FixedClock implements Clock {
  now(): number {
    return 5000;
  }
}

/** Answers every request synchronously with the real fuzzer, so no timing or Worker is involved. */
class SynchronousFuzzPort implements FuzzPort {
  post(request: FuzzRequestEnvelope, handlers: FuzzPortHandlers): void {
    handlers.onResult(
      request.requestId,
      fuzzProgram(request.program, request.invariant, request.config),
    );
  }
  cancel(): void {}
}

type E2EStep = SessionCommand | { readonly type: 'FUZZ' };

const e2eStepArb: fc.Arbitrary<E2EStep> = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...PRESET_REGISTRY).map((p): E2EStep => ({ type: 'SELECT_PRESET', presetId: p.meta.id })) },
  { weight: 3, arbitrary: fc.constant<E2EStep>({ type: 'TOGGLE_FIX' }) },
  { weight: 3, arbitrary: fc.constant<E2EStep>({ type: 'RUN_VERIFY' }) },
  { weight: 1, arbitrary: fc.constant<E2EStep>({ type: 'FUZZ' }) },
);

function driveController(steps: readonly E2EStep[]): SessionController {
  const controller = new SessionController(PRESET_REGISTRY, {
    clock: new FixedClock(),
    fuzzPort: new SynchronousFuzzPort(),
  });
  for (const step of steps) {
    if (step.type === 'FUZZ') controller.requestFuzz();
    else controller.dispatch(step);
  }
  return controller;
}

/** Every receipt the session can export at its end, with the wall-clock `elapsedMs` zeroed. */
function exportEverything(controller: SessionController): {
  readonly receipts: readonly ExportedReceipt[];
  readonly texts: readonly string[];
  readonly names: readonly string[];
} {
  const state = controller.getState();
  const preset = PRESET_REGISTRY[state.presetIndex];
  if (preset === undefined) throw new RangeError('preset index outside the registry');
  const receipts: ExportedReceipt[] = [];
  for (const p of PRESET_REGISTRY) {
    for (const variant of ['FAULTY', 'FIXED'] as const) {
      const stored = state.results.get(resultKey(p.meta.id, variant));
      if (stored === undefined) continue;
      const shown = p === preset && variant === state.variant;
      const built = buildExportedReceipt(
        p,
        variant,
        stored,
        shown ? state.fuzzTelemetry : undefined,
        shown ? state.proofDelta : undefined,
      );
      receipts.push({ ...built, elapsedMs: 0 });
    }
  }
  return {
    receipts,
    texts: receipts.flatMap((r) => [formatReceiptJson(r), formatReceiptMarkdown(r)]),
    names: receipts.map(receiptFileBaseName),
  };
}

describe('Property 61: End-to-end receipt determinism', () => {
  /**
   * Feature: instrument-ui, Property 61: End-to-end receipt determinism
   *
   * **Validates: Requirements 18.7**
   */
  it('two fresh SessionControllers given the same commands export identical receipts except elapsedMs', () => {
    fc.assert(
      fc.property(fc.array(e2eStepArb, { maxLength: 8 }), (steps) => {
        const a = driveController(steps);
        const b = driveController(steps);

        expect(isExportDisabled(a.getState(), PRESET_REGISTRY)).toBe(
          isExportDisabled(b.getState(), PRESET_REGISTRY),
        );
        const exportedA = exportEverything(a);
        const exportedB = exportEverything(b);
        expect(exportedB.receipts).toEqual(exportedA.receipts);
        expect(exportedB.texts).toEqual(exportedA.texts);
        expect(exportedB.names).toEqual(exportedA.names);
        expect(exportedB.receipts.map((r) => r.circuitDigest)).toEqual(
          exportedA.receipts.map((r) => r.circuitDigest),
        );
        // With a fixed fake Clock, fuzz telemetry (including elapsedMs) matches as well.
        expect(b.getState().fuzzTelemetry).toEqual(a.getState().fuzzTelemetry);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('a full verify, toggle, fuzz scenario exports a receipt with a digest, fuzz block, and proof delta', () => {
    const steps: E2EStep[] = [
      { type: 'RUN_VERIFY' },
      { type: 'FUZZ' },
      { type: 'TOGGLE_FIX' },
      { type: 'RUN_VERIFY' },
    ];
    const a = exportEverything(driveController(steps));
    const b = exportEverything(driveController(steps));
    expect(a.receipts).toHaveLength(2);
    expect(b.receipts).toEqual(a.receipts);
    expect(a.receipts[0]?.circuitDigest).toHaveLength(64);
    expect(a.receipts[1]?.proofDelta).toBeDefined();
  });
});
