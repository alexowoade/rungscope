/**
 * Diagnostic_Strip DOM panel: the bottom region of the instrument (impure shell, DOM only).
 *
 * All decisions come from pure selectors: `diagnosticSummary` (BFS summary), `selectBlameReadout`
 * (Blame_Readout), `proofDeltaHeading` / `ProofDelta` (Proof_Delta_Banner) and
 * `fuzzTelemetryText` (Fuzz_Telemetry_Readout). This module only copies their output into
 * `textContent`, `className`, `hidden` and `style.color`.
 *
 * DOM contract shared with `src/style.css` (BEM-like, block `rs-diag`):
 *
 *   section#diagnostic-strip.rs-diag                         root; `role="region"`, aria-label
 *   ├─ div#bfs-summary.rs-diag__panel.rs-diag__bfs
 *   │    ├─ .rs-diag__label                                  "BFS VERIFICATION"
 *   │    ├─ .rs-diag__bfs-text                               diagnosticSummary(...).text, or
 *   │    │    modifiers: --safe | --violation | --bounded    the verify error, or an idle text
 *   │    │               | --error | --idle                  (colored from the summary color)
 *   │    └─ p.rs-diag__gloss                                 INVARIANT_GLOSS_TEXT
 *   ├─ div#blame-readout.rs-diag__panel.rs-diag__blame       data-active="true|false";
 *   │    │   modifier: rs-diag__blame--active (red border     red border while the Selected_Cycle
 *   │    │   while the Selected_Cycle is a Violating_Cycle)    is a Violating_Cycle (Req 12.7)
 *   │    ├─ .rs-diag__label                                  "CAUSAL BLAME" + span.rs-diag__label-gloss
 *   │    ├─ p.rs-diag__blame-info                            INFO text (Req 12.4, 12.5)
 *   │    ├─ p.rs-diag__blame-summary                         Blame_Report.summary (Req 12.1)
 *   │    └─ ul.rs-diag__blame-lines > li.rs-diag__blame-line one BlameEntry.sentence per entry
 *   ├─ div#proof-delta-banner.rs-diag__panel.rs-diag__delta  `hidden` while FAULTY or no delta
 *   │    │   modifiers: rs-diag__delta--holds | --fails | --neutral
 *   │    ├─ .rs-diag__delta-heading                          proofDeltaHeading text + color
 *   │    ├─ .rs-diag__delta-bound                            maxDepth / maxStates (fixed
 *   │    │                                                   BOUNDED_SAFE only, Req 13.5)
 *   │    ├─ .rs-diag__delta-row.rs-diag__delta-row--faulty   verdict, digest, states, depth, cex
 *   │    ├─ .rs-diag__delta-row.rs-diag__delta-row--fixed
 *   │    ├─ p.rs-diag__gloss                                 COUNTEREXAMPLE_GLOSS_TEXT
 *   │    └─ .rs-diag__delta-replay                           replay outcome text
 *   ├─ div#fuzz-readout.rs-diag__panel.rs-diag__fuzz         data-status = IDLE | RUNNING | ...
 *   │    ├─ .rs-diag__label                                  "ADVERSARIAL FUZZ"
 *   │    └─ .rs-diag__fuzz-text                              fuzzTelemetryText(...), or the
 *   │         modifiers: --error | --unavailable              unavailable message (Req 14.9)
 *   └─ div#fmea-panel.rs-diag__panel.rs-diag__fmea            built once and kept across renders;
 *        │   modifier: --stale (circuit changed since the sweep)
 *        ├─ button.rs-diag__fmea-button                      "Sensor Fault Sweep (FMEA)"
 *        └─ table.rs-diag__fmea-table                        one row per fault: input, stuck, verdict,
 *             tr.rs-diag__fmea-row--violation (clickable)     depth; guidance row under a violation
 *
 * The Blame_Readout lines of a BLAME readout carry `data-rung-index` / `data-tag`; clicking one
 * calls `callbacks.onBlameRungClick`, and the line of `view.clickedRungIndex` gets `--selected`.
 *
 * Multi-line texts (verify and fuzz errors) keep their `\n` separators; the stylesheet should set
 * `white-space: pre-line` on `.rs-diag__bfs-text` and `.rs-diag__fuzz-text`.
 *
 * Requirements: 4.2, 4.3, 4.6, 4.7, 12.1, 12.4, 12.5, 12.6, 12.7, 13.3, 13.4, 13.5, 13.6, 13.7,
 * 14.8, 14.9, 14.10, 15.1
 */

import type { Program } from "../plc/index";
import type { Preset } from "../presets/index";
import { DEFAULT_BOUNDS, runFmeaSweep } from "../verifier/index";
import type { CounterexampleTrace, FmeaResult, Invariant } from "../verifier/index";
import { PALETTE } from "./palette";
import {
  CAUSAL_BLAME_GLOSS_TEXT,
  COUNTEREXAMPLE_GLOSS_TEXT,
  INVARIANT_GLOSS_TEXT,
} from "./glossary";
import { proofDeltaHeading } from "./proofDelta";
import type { ProofDelta, VariantSummary } from "./proofDelta";
import {
  activeInvariant,
  activeProgram,
  activeResultKey,
  diagnosticSummary,
  fuzzTelemetryText,
  selectBlameReadout,
} from "./session";
import type { BlameReadout, SessionState } from "./session";

/** Requirement 14.9: shown in the Fuzz_Telemetry_Readout when no module Worker can be built. */
export const FUZZ_UNAVAILABLE_TEXT =
  "Fuzzing unavailable: module Web Workers are not supported";

/** Shown in the BFS panel before any Verification_Result exists for the displayed circuit. */
export const BFS_IDLE_TEXT = "No verification run yet.";

/** Number of leading digest characters shown per Variant in the Proof_Delta_Banner. */
const BANNER_DIGEST_CHARS = 12;

/** Everything `render` needs; the caller derives `selectedCycleViolating` from the engine. */
export interface DiagnosticStripView {
  readonly session: SessionState;
  readonly registry: readonly Preset[];
  /** True while the Selected_Cycle is a Violating_Cycle (Requirement 12.7). */
  readonly selectedCycleViolating: boolean;
  /** `FuzzClient.supported`; false shows the unavailable message (Requirement 14.9). */
  readonly fuzzSupported: boolean;
  /** Rung index of the Blame_Readout line the user clicked, if any. */
  readonly clickedRungIndex?: number;
}

/** What the FMEA panel hands to the app when the user picks a violating fault row. */
export interface FmeaTraceSelection {
  readonly label: string;
  readonly trace: CounterexampleTrace;
  readonly program: Program;
}

export interface DiagnosticCallbacks {
  onLoadFmeaTrace?(selection: FmeaTraceSelection): void;
  /** `tag` is the output tag (bit or Timer name) the blamed rung writes. */
  onBlameRungClick?(rungIndex: number, tag: string): void;
}

export interface DiagnosticStripHandle {
  readonly element: HTMLElement;
  render(view: DiagnosticStripView): void;
}

interface Panels {
  readonly bfs: HTMLElement;
  readonly blame: HTMLElement;
  readonly delta: HTMLElement;
  readonly fuzz: HTMLElement;
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function panel(doc: Document, id: string, className: string): HTMLElement {
  const node = el(doc, "div", `rs-diag__panel ${className}`);
  node.id = id;
  return node;
}

/** Creates the strip and its four panels. The caller appends `element` into `#app`. */
export function createDiagnosticStrip(
  doc: Document = document,
  callbacks: DiagnosticCallbacks = {},
): DiagnosticStripHandle {
  const root = el(doc, "section", "rs-diag");
  root.id = "diagnostic-strip";
  root.setAttribute("role", "region");
  root.setAttribute("aria-label", "Diagnostic strip");

  const panels: Panels = {
    bfs: panel(doc, "bfs-summary", "rs-diag__bfs"),
    blame: panel(doc, "blame-readout", "rs-diag__blame"),
    delta: panel(doc, "proof-delta-banner", "rs-diag__delta"),
    fuzz: panel(doc, "fuzz-readout", "rs-diag__fuzz"),
  };
  panels.delta.hidden = true;
  const fmea = createFmeaPanel(doc, callbacks);
  root.append(panels.bfs, panels.blame, panels.delta, panels.fuzz, fmea.element);

  return {
    element: root,
    render(view: DiagnosticStripView): void {
      renderBfs(doc, panels.bfs, view);
      renderBlame(doc, panels.blame, view, callbacks);
      renderDelta(doc, panels.delta, view);
      renderFuzz(doc, panels.fuzz, view);
      fmea.update(view);
    },
  };
}

// ---------------------------------------------------------------------------
// BFS summary (Requirements 4.2, 4.3, 4.6, 4.7)
// ---------------------------------------------------------------------------

function renderBfs(
  doc: Document,
  host: HTMLElement,
  view: DiagnosticStripView,
): void {
  const { session, registry } = view;
  const label = el(doc, "div", "rs-diag__label", "BFS VERIFICATION");
  const text = el(doc, "div", "rs-diag__bfs-text");

  const preset = registry[session.presetIndex];
  const stored =
    preset === undefined
      ? undefined
      : session.results.get(activeResultKey(session, preset));

  if (session.lastVerifyError !== undefined) {
    // Requirements 4.6, 4.7: validation codes/messages, or the thrown message.
    text.textContent = session.lastVerifyError.message;
    text.classList.add("rs-diag__bfs-text--error");
    text.style.color = PALETTE.fault;
  } else if (stored !== undefined) {
    const summary = diagnosticSummary(stored.receipt);
    text.textContent = summary.text;
    const modifier =
      summary.verdict === "VIOLATION"
        ? "violation"
        : summary.verdict === "BOUNDED_SAFE"
          ? "bounded"
          : "safe";
    text.classList.add(`rs-diag__bfs-text--${modifier}`);
    text.style.color = summary.color;
  } else {
    text.textContent = BFS_IDLE_TEXT;
    text.classList.add("rs-diag__bfs-text--idle");
  }
  host.replaceChildren(label, text, el(doc, "p", "rs-diag__gloss rs-gloss", INVARIANT_GLOSS_TEXT));
}

// ---------------------------------------------------------------------------
// Blame_Readout (Requirements 12.1, 12.4-12.7)
// ---------------------------------------------------------------------------

function renderBlame(
  doc: Document,
  host: HTMLElement,
  view: DiagnosticStripView,
  callbacks: DiagnosticCallbacks,
): void {
  const readout: BlameReadout = selectBlameReadout(view.session, view.registry);
  const label = el(doc, "div", "rs-diag__label", "CAUSAL BLAME");
  label.append(el(doc, "span", "rs-diag__label-gloss rs-gloss", CAUSAL_BLAME_GLOSS_TEXT));
  const children: HTMLElement[] = [label];

  if (readout.kind === "INFO") {
    children.push(el(doc, "p", "rs-diag__blame-info", readout.text));
  } else {
    // Requirements 12.1, 12.6: summary and one line per entry, verbatim.
    children.push(el(doc, "p", "rs-diag__blame-summary", readout.summary));
    const list = el(doc, "ul", "rs-diag__blame-lines");
    readout.lines.forEach((line, index) => {
      const item = el(doc, "li", "rs-diag__blame-line", line);
      const entry = readout.report.entries[index];
      if (entry !== undefined && entry.rungIndex >= 0) {
        const { rungIndex, tag } = entry;
        item.dataset["rungIndex"] = String(rungIndex);
        item.dataset["tag"] = tag;
        item.tabIndex = 0;
        item.setAttribute("role", "button");
        item.classList.add("rs-diag__blame-line--clickable");
        if (view.clickedRungIndex === rungIndex) {
          item.classList.add("rs-diag__blame-line--selected");
          item.setAttribute("aria-pressed", "true");
        }
        item.addEventListener("click", () => callbacks.onBlameRungClick?.(rungIndex, tag));
        item.addEventListener("keydown", (event: KeyboardEvent) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            callbacks.onBlameRungClick?.(rungIndex, tag);
          }
        });
      }
      list.append(item);
    });
    children.push(list);
  }

  const active = view.selectedCycleViolating;
  host.classList.toggle("rs-diag__blame--active", active);
  host.dataset["active"] = active ? "true" : "false";
  host.replaceChildren(...children);
}

// ---------------------------------------------------------------------------
// Proof_Delta_Banner (Requirements 13.3-13.7)
// ---------------------------------------------------------------------------

function variantRowText(name: string, v: VariantSummary): string {
  return (
    `${name}: ${v.verdict} | ${v.circuitDigest.slice(0, BANNER_DIGEST_CHARS)} | ` +
    `${v.exploredStates} states | depth ${v.depthReached} | ` +
    `counterexample ${v.counterexampleLength}`
  );
}

function replayText(delta: ProofDelta): string {
  return delta.replay.kind === "HOLDS"
    ? `Replay of faulty stimulus: holds in all ${delta.replay.cycles} cycles`
    : `Replay of faulty stimulus: violated at cycle ${delta.replay.atCycle}`;
}

function renderDelta(
  doc: Document,
  host: HTMLElement,
  view: DiagnosticStripView,
): void {
  const { session } = view;
  const delta = session.proofDelta;
  // Requirement 13.7: hidden while FAULTY (and when there is nothing to show).
  if (session.variant === "FAULTY" || delta === undefined) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.hidden = false;

  const heading = proofDeltaHeading(delta);
  const modifier =
    heading.text === "FIX HOLDS"
      ? "holds"
      : heading.text === "FIX FAILS"
        ? "fails"
        : "neutral";
  host.classList.remove(
    "rs-diag__delta--holds",
    "rs-diag__delta--fails",
    "rs-diag__delta--neutral",
  );
  host.classList.add(`rs-diag__delta--${modifier}`);

  const headingEl = el(doc, "div", "rs-diag__delta-heading", heading.text);
  headingEl.style.color = heading.color;
  const children: HTMLElement[] = [headingEl];

  // Requirement 13.5: bound info next to the heading while the fixed Verdict is BOUNDED_SAFE.
  if (delta.fixed.verdict === "BOUNDED_SAFE") {
    const bound = el(
      doc,
      "span",
      "rs-diag__delta-bound",
      `bound hit: ${delta.fixed.boundHit} (maxDepth ${delta.fixed.maxDepth}, maxStates ${delta.fixed.maxStates})`,
    );
    bound.style.color = PALETTE.warning;
    children.push(bound);
  }

  children.push(
    el(
      doc,
      "div",
      "rs-diag__delta-row rs-diag__delta-row--faulty",
      variantRowText("FAULTY", delta.faulty),
    ),
    el(
      doc,
      "div",
      "rs-diag__delta-row rs-diag__delta-row--fixed",
      variantRowText("FIXED", delta.fixed),
    ),
    el(doc, "p", "rs-diag__gloss rs-gloss", COUNTEREXAMPLE_GLOSS_TEXT),
    el(doc, "div", "rs-diag__delta-replay", replayText(delta)),
  );
  host.replaceChildren(...children);
}

// ---------------------------------------------------------------------------
// Fuzz_Telemetry_Readout (Requirements 14.8, 14.9, 14.10, 15.1)
// ---------------------------------------------------------------------------

function renderFuzz(
  doc: Document,
  host: HTMLElement,
  view: DiagnosticStripView,
): void {
  const telemetry = view.session.fuzzTelemetry;
  const label = el(doc, "div", "rs-diag__label", "ADVERSARIAL FUZZ");
  const text = el(doc, "div", "rs-diag__fuzz-text");

  if (!view.fuzzSupported) {
    text.textContent = FUZZ_UNAVAILABLE_TEXT;
    text.classList.add("rs-diag__fuzz-text--unavailable");
    text.style.color = PALETTE.warning;
    host.dataset["status"] = "UNAVAILABLE";
  } else {
    text.textContent = fuzzTelemetryText(telemetry);
    if (telemetry.status === "ERROR") {
      text.classList.add("rs-diag__fuzz-text--error");
      text.style.color = PALETTE.fault;
    }
    host.dataset["status"] = telemetry.status;
  }
  host.replaceChildren(label, text);
}

// ---------------------------------------------------------------------------
// Sensor Fault Sweep (FMEA) panel (Requirements 6.1-6.6)
// ---------------------------------------------------------------------------

export const FMEA_BUTTON_LABEL = "Sensor Fault Sweep (FMEA)";

interface FmeaSweep {
  readonly result: FmeaResult;
  /** The Program the sweep ran on; a different active Program marks the table stale. */
  readonly program: Program;
  readonly invariant: Invariant;
}

/** Built once and kept across renders, so the table survives scrubbing and re-rendering. */
function createFmeaPanel(
  doc: Document,
  callbacks: DiagnosticCallbacks,
): { readonly element: HTMLElement; update(view: DiagnosticStripView): void } {
  const host = panel(doc, "fmea-panel", "rs-diag__fmea");
  const label = el(doc, "div", "rs-diag__label", "SENSOR FAULT SWEEP");
  const button = el(doc, "button", "rs-diag__fmea-button", FMEA_BUTTON_LABEL);
  button.type = "button";
  const output = el(doc, "div", "rs-diag__fmea-output");
  host.append(label, button, output);

  let latest: DiagnosticStripView | undefined;
  let sweep: FmeaSweep | undefined;

  function current(): { program: Program; invariant: Invariant } | undefined {
    if (latest === undefined) return undefined;
    const preset = latest.registry[latest.session.presetIndex];
    if (preset === undefined) return undefined;
    return {
      program: activeProgram(latest.session, preset),
      invariant: activeInvariant(latest.session, preset),
    };
  }

  function showSweep(done: FmeaSweep): void {
    if (!done.result.ok) {
      output.replaceChildren(
        el(doc, "p", "rs-diag__fmea-error", done.result.errors.map((e) => `${e.code}: ${e.message}`).join("\n")),
      );
      return;
    }
    const table = el(doc, "table", "rs-diag__fmea-table");
    const head = el(doc, "tr", "rs-diag__fmea-head");
    for (const name of ["Input", "Stuck", "Verdict", "Depth"]) head.append(el(doc, "th", "", name));
    table.append(head);
    for (const row of done.result.rows) {
      const tr = el(doc, "tr", "rs-diag__fmea-row");
      const violation = row.verdict === "VIOLATION";
      tr.classList.add(violation ? "rs-diag__fmea-row--violation" : "rs-diag__fmea-row--ok");
      tr.dataset["input"] = row.input;
      tr.dataset["stuck"] = String(row.stuck);
      tr.dataset["verdict"] = row.verdict;
      for (const cell of [row.input, `stuck-at-${row.stuck}`, row.verdict, String(row.depthReached)]) {
        tr.append(el(doc, "td", "", cell));
      }
      table.append(tr);
      if (violation && row.counterexample !== undefined && row.faultedProgram !== undefined) {
        const trace = row.counterexample;
        const faulted = row.faultedProgram;
        const pick = (): void =>
          callbacks.onLoadFmeaTrace?.({
            label: `${row.input} stuck-at-${row.stuck}`,
            trace,
            program: faulted,
          });
        tr.tabIndex = 0;
        tr.setAttribute("role", "button");
        tr.addEventListener("click", pick);
        tr.addEventListener("keydown", (event: KeyboardEvent) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            pick();
          }
        });
        const guidance = el(doc, "tr", "rs-diag__fmea-guidance");
        const cell = el(doc, "td", "", row.wiringGuidance);
        cell.colSpan = 4;
        guidance.append(cell);
        table.append(guidance);
      }
    }
    output.replaceChildren(table);
  }

  button.addEventListener("click", () => {
    const now = current();
    if (now === undefined) return;
    sweep = {
      result: runFmeaSweep(now.program, now.invariant, DEFAULT_BOUNDS),
      program: now.program,
      invariant: now.invariant,
    };
    showSweep(sweep);
    host.classList.remove("rs-diag__fmea--stale");
  });

  return {
    element: host,
    update(view: DiagnosticStripView): void {
      latest = view;
      const now = current();
      const stale =
        sweep !== undefined &&
        now !== undefined &&
        (sweep.program !== now.program || sweep.invariant !== now.invariant);
      host.classList.toggle("rs-diag__fmea--stale", stale);
    },
  };
}
