// @vitest-environment jsdom
/**
 * jsdom unit tests for the Diagnostic_Strip (`src/ui/diagnosticStrip.ts`).
 *
 * Requirements: 4.2, 4.3, 4.6, 4.7, 12.1, 12.4, 12.5, 12.6, 12.7, 13.3, 13.4, 13.5, 13.6, 13.7,
 * 14.8, 14.9, 14.10, 15.1
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  BFS_IDLE_TEXT,
  createDiagnosticStrip,
  FUZZ_UNAVAILABLE_TEXT,
} from '../../src/ui/diagnosticStrip';
import type { DiagnosticStripHandle } from '../../src/ui/diagnosticStrip';
import { PALETTE } from '../../src/ui/palette';
import type { ProofDelta } from '../../src/ui/proofDelta';
import {
  diagnosticSummary,
  fuzzTelemetryText,
  NO_VIOLATION_TEXT,
  resultKey,
  selectBlameReadout,
} from '../../src/ui/session';
import type { FuzzTelemetry, SessionState } from '../../src/ui/session';
import { normalizeColor, REGISTRY, sessionAfter, TOGGLE_FIX, VERIFY } from './domFixtures';

function mount(): DiagnosticStripHandle {
  const strip = createDiagnosticStrip(document);
  document.body.appendChild(strip.element);
  return strip;
}

function renderSession(
  strip: DiagnosticStripHandle,
  session: SessionState,
  options: { violating?: boolean; fuzzSupported?: boolean } = {},
): void {
  strip.render({
    session,
    registry: REGISTRY,
    selectedCycleViolating: options.violating ?? false,
    fuzzSupported: options.fuzzSupported ?? true,
  });
}

function q(selector: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(selector);
  if (node === null) throw new Error(`missing ${selector}`);
  return node;
}

function withTelemetry(session: SessionState, telemetry: FuzzTelemetry): SessionState {
  return { ...session, fuzzTelemetry: telemetry };
}

beforeEach(() => {
  document.body.replaceChildren();
});

describe('structure', () => {
  it('creates a labelled region with the four panels', () => {
    const strip = mount();
    renderSession(strip, sessionAfter());
    expect(strip.element.id).toBe('diagnostic-strip');
    expect(strip.element.getAttribute('role')).toBe('region');
    for (const id of ['bfs-summary', 'blame-readout', 'proof-delta-banner', 'fuzz-readout']) {
      expect(strip.element.querySelector(`#${id}`)).not.toBeNull();
    }
  });
});

describe('BFS summary (Req 4.2, 4.3, 4.6, 4.7)', () => {
  it('shows an idle text before any verification result exists', () => {
    const strip = mount();
    renderSession(strip, sessionAfter());
    expect(q('.rs-diag__bfs-text').textContent).toBe(BFS_IDLE_TEXT);
    expect(q('.rs-diag__bfs-text').classList.contains('rs-diag__bfs-text--idle')).toBe(true);
  });

  it('shows the receipt summary and a red violation modifier for the faulty variant', () => {
    const strip = mount();
    const session = sessionAfter(VERIFY);
    const preset = REGISTRY[0];
    const stored = preset && session.results.get(resultKey(preset.meta.id, 'FAULTY'));
    if (stored === undefined) throw new Error('no stored result');
    renderSession(strip, session);

    const summary = diagnosticSummary(stored.receipt);
    const text = q('.rs-diag__bfs-text');
    expect(summary.verdict).toBe('VIOLATION');
    expect(text.textContent).toBe(summary.text);
    expect(text.textContent).toContain(`${stored.receipt.exploredStates} states`);
    expect(text.textContent).toContain(`depth ${stored.receipt.depthReached}`);
    expect(text.classList.contains('rs-diag__bfs-text--violation')).toBe(true);
    expect(text.style.color).toBe(normalizeColor(document, PALETTE.fault));
  });

  it('shows a bounded (amber) summary naming the bound for a truncated receipt', () => {
    const strip = mount();
    const session = sessionAfter(VERIFY);
    const preset = REGISTRY[0];
    const stored = preset && session.results.get(resultKey(preset.meta.id, 'FAULTY'));
    if (preset === undefined || stored === undefined) throw new Error('no stored result');
    const receipt = {
      ...stored.receipt,
      verdict: 'BOUNDED_SAFE' as const,
      truncated: true,
      boundHit: 'MAX_DEPTH' as const,
      counterexampleLength: 0,
    };
    const results = new Map(session.results);
    results.set(resultKey(preset.meta.id, 'FAULTY'), { ...stored, receipt });
    renderSession(strip, { ...session, results });

    const text = q('.rs-diag__bfs-text');
    expect(text.textContent).toContain('BOUNDED_SAFE');
    expect(text.textContent).toContain(
      `bound hit: MAX_DEPTH (maxDepth ${receipt.maxDepth}, maxStates ${receipt.maxStates})`,
    );
    expect(text.classList.contains('rs-diag__bfs-text--bounded')).toBe(true);
    expect(text.style.color).toBe(normalizeColor(document, PALETTE.warning));
  });

  it('shows the verify error message in fault red, taking precedence over a stored result', () => {
    const strip = mount();
    const session: SessionState = {
      ...sessionAfter(VERIFY),
      lastVerifyError: { kind: 'THROWN', message: 'boom: bounds invalid' },
    };
    renderSession(strip, session);
    const text = q('.rs-diag__bfs-text');
    expect(text.textContent).toBe('boom: bounds invalid');
    expect(text.classList.contains('rs-diag__bfs-text--error')).toBe(true);
    expect(text.style.color).toBe(normalizeColor(document, PALETTE.fault));
  });

  it('shows a green SAFE-style summary for a stored non-violating fixed result', () => {
    const strip = mount();
    const session = sessionAfter(VERIFY, TOGGLE_FIX);
    const preset = REGISTRY[0];
    const stored = preset && session.results.get(resultKey(preset.meta.id, 'FIXED'));
    if (stored === undefined) throw new Error('no stored fixed result');
    renderSession(strip, session);
    expect(q('.rs-diag__bfs-text').textContent).toBe(diagnosticSummary(stored.receipt).text);
    expect(q('.rs-diag__bfs-text').textContent).not.toContain('VIOLATION');
  });
});

describe('Blame_Readout (Req 12.1, 12.4, 12.5, 12.6, 12.7)', () => {
  it('shows the informational no-violation text when the timeline source is NONE', () => {
    const strip = mount();
    renderSession(strip, sessionAfter());
    expect(q('.rs-diag__blame-info').textContent).toBe(NO_VIOLATION_TEXT);
    expect(document.querySelector('.rs-diag__blame-line')).toBeNull();
  });

  it('copies the Blame_Report summary and one sentence per entry verbatim', () => {
    const strip = mount();
    const session = sessionAfter(VERIFY);
    const readout = selectBlameReadout(session, REGISTRY);
    if (readout.kind !== 'BLAME') throw new Error('expected a blame readout');
    renderSession(strip, session, { violating: true });

    expect(q('.rs-diag__blame-summary').textContent).toBe(readout.report.summary);
    const lines = Array.from(document.querySelectorAll('.rs-diag__blame-line')).map(
      (li) => li.textContent,
    );
    expect(lines.length).toBeGreaterThan(0);
    expect(lines).toEqual(readout.report.entries.map((e) => e.sentence));
    expect(document.querySelector('.rs-diag__blame-info')).toBeNull();
  });

  it('shows the "invariant holds" text for a non-violating fixed replay', () => {
    const strip = mount();
    const session = sessionAfter(VERIFY, TOGGLE_FIX);
    const readout = selectBlameReadout(session, REGISTRY);
    if (readout.kind !== 'INFO') throw new Error('expected an info readout');
    renderSession(strip, session);
    expect(q('.rs-diag__blame-info').textContent).toBe(readout.text);
    expect(readout.text).toContain(`all ${session.activeTimeline.steps.length} cycles`);
  });

  it('marks the panel active (red-border class) only while the Selected_Cycle violates', () => {
    const strip = mount();
    const session = sessionAfter(VERIFY);
    const blame = q('#blame-readout');

    renderSession(strip, session, { violating: true });
    expect(blame.classList.contains('rs-diag__blame--active')).toBe(true);
    expect(blame.dataset['active']).toBe('true');

    renderSession(strip, session, { violating: false });
    expect(blame.classList.contains('rs-diag__blame--active')).toBe(false);
    expect(blame.dataset['active']).toBe('false');
  });
});

describe('Proof_Delta_Banner (Req 13.3-13.7)', () => {
  it('is hidden while FAULTY, even when a proof delta is stored', () => {
    const strip = mount();
    const fixedSession = sessionAfter(VERIFY, TOGGLE_FIX);
    expect(fixedSession.proofDelta).toBeDefined();
    renderSession(strip, { ...fixedSession, variant: 'FAULTY' });
    expect(q('#proof-delta-banner').hidden).toBe(true);
    expect(q('#proof-delta-banner').childElementCount).toBe(0);
  });

  it('is hidden while FIXED when no proof delta exists', () => {
    const strip = mount();
    const { proofDelta: _omitted, ...rest } = sessionAfter(VERIFY, TOGGLE_FIX);
    renderSession(strip, { ...rest, variant: 'FIXED' });
    expect(q('#proof-delta-banner').hidden).toBe(true);
  });

  it('shows FIX HOLDS in phosphor green with both variant rows and the replay outcome', () => {
    const strip = mount();
    const session = sessionAfter(VERIFY, TOGGLE_FIX);
    const delta = session.proofDelta;
    if (delta === undefined) throw new Error('no proof delta');
    renderSession(strip, session);

    const banner = q('#proof-delta-banner');
    expect(banner.hidden).toBe(false);
    const heading = q('.rs-diag__delta-heading');
    expect(heading.textContent).toBe('FIX HOLDS');
    expect(heading.style.color).toBe(normalizeColor(document, PALETTE.phosphor));
    expect(banner.classList.contains('rs-diag__delta--holds')).toBe(true);

    expect(q('.rs-diag__delta-row--faulty').textContent).toBe(
      `FAULTY: ${delta.faulty.verdict} | ${delta.faulty.circuitDigest.slice(0, 12)} | ` +
        `${delta.faulty.exploredStates} states | depth ${delta.faulty.depthReached} | ` +
        `counterexample ${delta.faulty.counterexampleLength}`,
    );
    expect(q('.rs-diag__delta-row--fixed').textContent).toContain(
      `FIXED: ${delta.fixed.verdict} | ${delta.fixed.circuitDigest.slice(0, 12)}`,
    );
    expect(q('.rs-diag__delta-replay').textContent).toBe(
      `Replay of faulty stimulus: holds in all ${session.activeTimeline.steps.length} cycles`,
    );
    expect(document.querySelector('.rs-diag__delta-bound')).toBeNull();
  });

  it('shows FIX FAILS in fault red when the faulty stimulus violates the fixed circuit', () => {
    const strip = mount();
    const session = sessionAfter(VERIFY, TOGGLE_FIX);
    const base = session.proofDelta;
    if (base === undefined) throw new Error('no proof delta');
    const failing: ProofDelta = {
      ...base,
      replay: { kind: 'VIOLATED', atCycle: 3 },
      fixHolds: false,
    };
    renderSession(strip, { ...session, proofDelta: failing });

    const heading = q('.rs-diag__delta-heading');
    expect(heading.textContent).toBe('FIX FAILS');
    expect(heading.style.color).toBe(normalizeColor(document, PALETTE.fault));
    expect(q('#proof-delta-banner').classList.contains('rs-diag__delta--fails')).toBe(true);
    expect(q('.rs-diag__delta-replay').textContent).toBe(
      'Replay of faulty stimulus: violated at cycle 3',
    );
  });

  it('shows the explored bound beside the heading when the fixed verdict is BOUNDED_SAFE', () => {
    const strip = mount();
    const session = sessionAfter(VERIFY, TOGGLE_FIX);
    const base = session.proofDelta;
    if (base === undefined) throw new Error('no proof delta');
    const bounded: ProofDelta = {
      ...base,
      fixed: { ...base.fixed, verdict: 'BOUNDED_SAFE', boundHit: 'MAX_STATES', maxDepth: 7, maxStates: 900 },
    };
    renderSession(strip, { ...session, proofDelta: bounded });

    const bound = q('.rs-diag__delta-bound');
    expect(bound.textContent).toBe('bound hit: MAX_STATES (maxDepth 7, maxStates 900)');
    expect(bound.style.color).toBe(normalizeColor(document, PALETTE.warning));
  });

  it('hides again after the toggle back to FAULTY', () => {
    const strip = mount();
    renderSession(strip, sessionAfter(VERIFY, TOGGLE_FIX));
    expect(q('#proof-delta-banner').hidden).toBe(false);
    renderSession(strip, sessionAfter(VERIFY, TOGGLE_FIX, TOGGLE_FIX));
    expect(q('#proof-delta-banner').hidden).toBe(true);
  });
});

describe('Fuzz_Telemetry_Readout (Req 14.8, 14.9, 14.10, 15.1)', () => {
  const base = sessionAfter();

  it('shows the idle text and status attribute', () => {
    const strip = mount();
    renderSession(strip, base);
    expect(q('.rs-diag__fuzz-text').textContent).toBe(fuzzTelemetryText(base.fuzzTelemetry));
    expect(q('.rs-diag__fuzz-text').textContent).toContain('seed 42');
    expect(q('#fuzz-readout').dataset['status']).toBe('IDLE');
  });

  it('shows FUZZING with the planned runs while RUNNING', () => {
    const strip = mount();
    const running = sessionAfter({ type: 'BEGIN_FUZZ', requestId: 'r1', nowMs: 10 });
    renderSession(strip, running);
    expect(q('.rs-diag__fuzz-text').textContent).toBe(fuzzTelemetryText(running.fuzzTelemetry));
    expect(q('.rs-diag__fuzz-text').textContent).toContain('FUZZING');
    expect(q('.rs-diag__fuzz-text').textContent).toContain(
      `${running.fuzzTelemetry.plannedRuns} runs planned`,
    );
    expect(q('#fuzz-readout').dataset['status']).toBe('RUNNING');
  });

  it('shows runs and the shrink lengths for a found violation', () => {
    const strip = mount();
    const found = withTelemetry(base, {
      ...base.fuzzTelemetry,
      status: 'VIOLATION_FOUND',
      runs: 12,
      initialLength: 9,
      shrunkLength: 2,
      elapsedMs: 31.456,
    });
    renderSession(strip, found);
    const text = q('.rs-diag__fuzz-text').textContent ?? '';
    expect(text).toBe(fuzzTelemetryText(found.fuzzTelemetry));
    expect(text).toContain('12 runs');
    expect(text).toContain('shrunk 9 → 2 cycles');
    expect(text).toContain('31.46 ms');
  });

  it('shows "No violation found" when the fuzzer finds nothing', () => {
    const strip = mount();
    renderSession(
      strip,
      withTelemetry(base, { ...base.fuzzTelemetry, status: 'NO_VIOLATION_FOUND', runs: 200 }),
    );
    expect(q('.rs-diag__fuzz-text').textContent).toBe('No violation found, seed 42, 200 runs');
  });

  it('shows the error message in fault red with the error modifier', () => {
    const strip = mount();
    renderSession(
      strip,
      withTelemetry(base, {
        ...base.fuzzTelemetry,
        status: 'ERROR',
        errorMessage: 'E1: bad program\nE2: bad invariant',
      }),
    );
    const text = q('.rs-diag__fuzz-text');
    expect(text.textContent).toBe('E1: bad program\nE2: bad invariant');
    expect(text.classList.contains('rs-diag__fuzz-text--error')).toBe(true);
    expect(text.style.color).toBe(normalizeColor(document, PALETTE.fault));
    expect(q('#fuzz-readout').dataset['status']).toBe('ERROR');
  });

  it('shows the unavailable message in amber when module Workers are unsupported', () => {
    const strip = mount();
    renderSession(strip, base, { fuzzSupported: false });
    const text = q('.rs-diag__fuzz-text');
    expect(text.textContent).toBe(FUZZ_UNAVAILABLE_TEXT);
    expect(text.textContent).toBe('Fuzzing unavailable: module Web Workers are not supported');
    expect(text.style.color).toBe(normalizeColor(document, PALETTE.warning));
    expect(q('#fuzz-readout').dataset['status']).toBe('UNAVAILABLE');
  });
});
