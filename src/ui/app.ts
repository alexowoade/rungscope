/**
 * `mountInstrument`: the single integration point of the Instrument_UI (impure shell).
 *
 * Builds the five regions inside the given root (Bezel_Bar, Plant_Panel, Ladder_Panel, CRT_Panel
 * with its Cycle_Scrubber, Diagnostic_Strip), constructs the controllers and adapters
 * (`SessionController` with `FuzzClient` as its fuzz port, `TimelineController`, `AudioEngine`),
 * and wires them together. Every decision comes from the pure core; this module only forwards
 * intents, copies state into panels, and owns the three timers the instrument needs:
 *
 * - the playback loop (`requestAnimationFrame` -> `timeline.tick(delta)`), running only while the
 *   Timeline_Controller `playing` flag is set (Requirement 10.8);
 * - the fuzz elapsed-time tick (`setInterval` -> `session.tick()`), running only while the fuzz
 *   status is `RUNNING` (Requirement 15.9);
 * - the CRT frame loop, owned by `CrtRenderer`, which keeps drawing while a fuzz run is RUNNING.
 *
 * Whenever `SessionState.activeTimeline` changes identity (preset switch, Verify, fuzz result,
 * Variant toggle) exactly one `REPLACE` is issued to the Timeline_Controller with the new length
 * N, which resets the Selected_Cycle to T=0 and clears the playing flag (Requirement 10.16).
 *
 * A failure while building or drawing one panel is contained: that panel shows a text message and
 * every other region stays operational (Requirement 1.9).
 *
 * Requirements: 1.1, 1.9, 7.1, 9.12, 10.1, 10.8, 10.11, 10.12, 10.13, 10.15, 10.16, 14.6, 14.9,
 * 15.9, 16.1, 16.3, 16.4, 16.5, 16.6
 */

import { PRESET_REGISTRY } from '../presets/index';
import type { Preset } from '../presets/index';
import { parseIlToCircuit, serializeCircuitToIl } from '../plc/index';
import type { PlcState, Program } from '../plc/index';
import type { BlameReport, Invariant } from '../verifier/index';
import { CrtRenderer, computePlotRect } from '../crt/renderer';
import { columnWidthFor } from '../crt/waveformLayout';
import { decideAudioCue } from './audioCue';
import { AudioEngine } from './audioEngine';
import { createBezel } from './bezel';
import { createDiagnosticStrip } from './diagnosticStrip';
import type { FmeaTraceSelection } from './diagnosticStrip';
import { FuzzClient } from './fuzzClient';
import { wireArrowKeys } from './keyboard';
import { LADDER_METRICS, computeLadderLayout } from './ladderLayout';
import type { LadderLayout } from './ladderLayout';
import {
  LADDER_FALLBACK_MESSAGE,
  accessibleSummary,
  drawLadder,
  prepareLadderCanvas,
  snapshotForCycle,
  wireLadderClick,
  wireLadderHover,
} from './ladderRenderer';
import type { LadderClick } from './ladderRenderer';
import { isViolatingCycle, plantMappingFor } from './plantMapping';
import { mountPlantPanel, plcStateAtCycle } from './plantPanel';
import {
  SessionController,
  activeInvariant,
  activeProgram,
  selectBlameReport,
} from './session';
import type { BypassMap, SessionCommand, SessionState } from './session';
import { decodeShareHash, encodeShareHash, SHARE_HASH_PREFIX } from './shareUrl';
import { TimelineController, scrubColumnFromX } from './timeline';
import type { TimelineState } from './timeline';

/** Shown in the CRT_Panel when the browser gives no 2D context for the CRT_Canvas (Req 1.9). */
export const CRT_FALLBACK_MESSAGE =
  'Oscilloscope unavailable: this browser did not provide a 2D canvas context for the CRT canvas.';

/** Interval of the fuzz elapsed-time refresh while a run is RUNNING. */
export const FUZZ_TICK_INTERVAL_MS = 100;

/**
 * Preset the instrument starts on (FAULTY variant). `thermal-interlock-race` has a multi-cycle
 * counterexample, so the CRT, ladder, plant panel and blame readout all have something to show
 * at load. When the registry has no Preset with this id the instrument stays on index 0.
 */
export const DEFAULT_PRESET_ID = 'thermal-interlock-race';

/** Prefix of the text shown in place of a panel that failed to build. */
const PANEL_FAILURE_PREFIX = 'Panel unavailable: ';

// ---------------------------------------------------------------------------
// Frame: everything one render pass derives from the two controllers
// ---------------------------------------------------------------------------

interface Frame {
  readonly session: SessionState;
  readonly timeline: TimelineState;
  readonly preset: Preset;
  /**
   * The displayed Program: the edited Circuit if any, else the Preset Variant; while an FMEA
   * counterexample is loaded, the faulted Program that counterexample was produced from.
   */
  readonly program: Program;
  readonly invariant: Invariant;
  /** What the ladder layout is built from: `program`, or the editor's shadow with its ghosts. */
  readonly layoutProgram: Program;
  readonly ghosts: BypassMap | undefined;
  /** Blame_Readout rung the user clicked, and the output tag it writes (cross-highlight). */
  readonly clickedRungIndex: number | undefined;
  readonly clickedTag: string | undefined;
  /** PLC_State of the Selected_Cycle (the initial state at T=0). */
  readonly plcState: PlcState;
  /** True while the Selected_Cycle is a Violating_Cycle. */
  readonly violating: boolean;
}

interface Panel<TArg> {
  readonly element: HTMLElement;
  /** Absent when the panel failed to build; the panel then shows only its failure text. */
  readonly render: ((arg: TArg) => void) | undefined;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function textElement<K extends 'p' | 'h2'>(
  doc: Document,
  tag: K,
  className: string,
  text: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

/** Runs `build`; on failure replaces the section's content with a text message. */
function buildPanel<TArg>(
  doc: Document,
  section: HTMLElement,
  failureClass: string,
  build: () => (arg: TArg) => void,
): Panel<TArg> {
  try {
    return { element: section, render: build() };
  } catch (error) {
    section.replaceChildren(
      textElement(doc, 'p', failureClass, `${PANEL_FAILURE_PREFIX}${describeError(error)}`),
    );
    return { element: section, render: undefined };
  }
}

function button(
  doc: Document,
  id: string,
  testId: string,
  label: string,
  accessibleName: string,
): HTMLButtonElement {
  const node = doc.createElement('button');
  node.type = 'button';
  node.id = id;
  node.className = 'rs-scrubber__button';
  node.setAttribute('data-testid', testId);
  node.setAttribute('aria-label', accessibleName);
  node.textContent = label;
  return node;
}

// ---------------------------------------------------------------------------
// Ladder_Panel (Requirements 6.12, 7.1, 7.8, 7.9, 7.11, 8.4, 8.5, 1.9)
// ---------------------------------------------------------------------------

/** Live-editor intents the ladder panel forwards to the app shell. */
interface LadderEditHandlers {
  onContactClick(click: LadderClick): void;
  onMoveRung(rungId: string, direction: 'UP' | 'DOWN'): void;
  /** Applies IL text from the drawer; the drawer has already parsed it successfully. */
  onApplyIl(text: string): void;
}

/** Collapsible "IL Code" drawer: view, edit, and apply the active Circuit as IEC 61131-3 IL. */
function createIlDrawer(
  doc: Document,
  onApply: (text: string) => void,
): { readonly element: HTMLElement; render(program: Program, invariant: Invariant): void } {
  const drawer = doc.createElement('section');
  drawer.className = 'rs-il';
  drawer.setAttribute('aria-label', 'IL Code');
  const toggle = doc.createElement('button');
  toggle.type = 'button';
  toggle.className = 'rs-il__toggle';
  toggle.setAttribute('data-testid', 'il-toggle');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.textContent = 'IL Code \u25B8';
  const body = doc.createElement('div');
  body.className = 'rs-il__body';
  body.hidden = true;
  const area = doc.createElement('textarea');
  area.className = 'rs-il__text';
  area.setAttribute('data-testid', 'il-text');
  area.setAttribute('aria-label', 'IEC 61131-3 Instruction List');
  area.spellcheck = false;
  area.rows = 10;
  const apply = doc.createElement('button');
  apply.type = 'button';
  apply.className = 'rs-il__apply';
  apply.setAttribute('data-testid', 'il-apply');
  apply.textContent = 'Apply';
  const errors = doc.createElement('ul');
  errors.className = 'rs-il__errors';
  errors.setAttribute('role', 'alert');
  body.append(area, apply, errors);
  drawer.append(toggle, body);

  toggle.addEventListener('click', () => {
    const open = body.hidden;
    body.hidden = !open;
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.textContent = open ? 'IL Code \u25BE' : 'IL Code \u25B8';
  });
  apply.addEventListener('click', () => {
    const parsed = parseIlToCircuit(area.value);
    if (parsed.ok) {
      errors.replaceChildren();
      onApply(area.value);
      return;
    }
    errors.replaceChildren(
      ...parsed.errors.map((error) => {
        const item = doc.createElement('li');
        item.className = 'rs-il__error';
        item.textContent = `line ${error.line}: ${error.message}`;
        return item;
      }),
    );
  });

  let shown: { program: Program; invariant: Invariant } | undefined;
  return {
    element: drawer,
    render(program, invariant): void {
      // Only a change of the active Circuit refreshes the text, so typing is never overwritten.
      if (shown !== undefined && shown.program === program && shown.invariant === invariant) return;
      shown = { program, invariant };
      area.value = serializeCircuitToIl(program, invariant);
      errors.replaceChildren();
    },
  };
}

function createLadderPanel(
  doc: Document,
  registry: readonly Preset[],
  getFrame: () => Frame,
  handlers: LadderEditHandlers,
): Panel<Frame> {
  const section = doc.createElement('section');
  section.id = 'ladder-panel';
  section.className = 'rs-ladder';
  section.setAttribute('aria-label', 'Ladder diagram');

  return buildPanel<Frame>(doc, section, 'rs-ladder__fallback', () => {
    const heading = textElement(doc, 'h2', 'rs-ladder__heading', 'LADDER LOGIC');
    const stage = doc.createElement('div');
    stage.className = 'rs-ladder__stage';
    const canvas = doc.createElement('canvas');
    canvas.id = 'ladder-canvas';
    canvas.className = 'rs-ladder__canvas';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-describedby', 'ladder-summary');
    canvas.setAttribute('aria-label', 'Ladder rung diagram');
    const tooltip = doc.createElement('div');
    tooltip.className = 'rs-ladder__tooltip';
    tooltip.setAttribute('role', 'tooltip');
    tooltip.hidden = true;
    // Per-rung scan-order buttons, positioned over the label gutter of the canvas.
    const reorder = doc.createElement('div');
    reorder.className = 'rs-ladder__reorder';
    // DOM overlay on the clicked Blame_Readout rung: a visible highlight band and the element
    // scrolled into view (the canvas itself is one tall bitmap, so it has no per-rung element).
    const marker = doc.createElement('div');
    marker.className = 'rs-ladder__rung-marker';
    marker.setAttribute('aria-hidden', 'true');
    marker.setAttribute('data-testid', 'ladder-rung-marker');
    marker.hidden = true;
    stage.append(canvas, marker, reorder, tooltip);

    // Visually hidden text alternative for the canvas (Requirement 7.11).
    const summary = doc.createElement('p');
    summary.id = 'ladder-summary';
    summary.className = 'rs-ladder__summary';
    summary.setAttribute('aria-live', 'polite');

    const fallback = textElement(doc, 'p', 'rs-ladder__fallback', LADDER_FALLBACK_MESSAGE);
    fallback.hidden = true;

    const ilDrawer = createIlDrawer(doc, handlers.onApplyIl);
    section.append(heading, stage, summary, fallback, ilDrawer.element);

    interface Prepared {
      readonly program: Program;
      readonly ghosts: BypassMap | undefined;
      readonly dpr: number;
      readonly layout: LadderLayout;
      readonly ctx: CanvasRenderingContext2D | undefined;
    }
    let prepared: Prepared | undefined;
    /** Rung the marker was last scrolled to; a re-render of the same rung must not scroll again. */
    let scrolledRungIndex: number | undefined;

    /**
     * Positions the marker on rung `rungIndex` of the freshly built layout (rung index is 0-based
     * on both sides: `BlameEntry.rungIndex` and `RungGeometry.index`), then scrolls it into view
     * once per new selection. Runs after the layout is prepared and the canvas drawn, so the
     * marker has its final position when the browser computes the scroll.
     */
    function syncRungMarker(layout: LadderLayout, rungIndex: number | undefined): void {
      const geometry = rungIndex === undefined ? undefined : layout.rungs[rungIndex];
      if (rungIndex === undefined || geometry === undefined) {
        marker.hidden = true;
        delete marker.dataset['rungIndex'];
        delete marker.dataset['rungId'];
        scrolledRungIndex = undefined;
        return;
      }
      marker.style.left = '0px';
      marker.style.top = `${geometry.y - 2}px`;
      marker.style.width = `${layout.width}px`;
      marker.style.height = `${geometry.height + 4}px`;
      marker.dataset['rungIndex'] = String(rungIndex);
      marker.dataset['rungId'] = geometry.id;
      marker.hidden = false;
      if (scrolledRungIndex !== rungIndex) {
        scrolledRungIndex = rungIndex;
        if (typeof marker.scrollIntoView === 'function') {
          marker.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
    }

    /**
     * Brings the blamed rung of a fresh counterexample into view inside the ladder panel, so the
     * red rung is on screen at first paint instead of below the fold. Scrolls the panel itself
     * (never the page) and only when the Preset, variant, trace source or blamed rung differ from
     * the last reveal, so a live edit or scrubbing back and forth never yanks the view. A rung the
     * user picked in the Blame_Readout is handled by the marker above instead.
     */
    let revealedKey: string | undefined;
    function revealBlamedRung(layout: LadderLayout, frame: Frame, blame: BlameReport | undefined): void {
      if (frame.clickedRungIndex !== undefined) return;
      const rungIndex = blame?.entries.find((entry) => entry.rungIndex >= 0)?.rungIndex;
      const geometry = rungIndex === undefined ? undefined : layout.rungs[rungIndex];
      if (rungIndex === undefined || geometry === undefined) return;
      const { presetIndex, variant, activeTimeline } = frame.session;
      const key = `${presetIndex}:${variant}:${activeTimeline.source}:${rungIndex}`;
      if (key === revealedKey) return;
      revealedKey = key;
      // Snap to a rung boundary (the middle of the gap above a rung) so no rung is sliced at the
      // top edge. Start at the rung above the blamed one for context when both fit; otherwise use
      // the largest boundary the panel can actually scroll to (it clamps at its scroll height)
      // that still shows the whole blamed rung.
      const gap = LADDER_METRICS.rungGap / 2;
      const gapAbove = (rungY: number): number => stage.offsetTop + rungY - gap;
      const previous = layout.rungs[rungIndex - 1];
      const wanted = gapAbove((previous ?? geometry).y);
      const blamedBottom = stage.offsetTop + geometry.y + geometry.height + gap;
      const viewHeight = section.clientHeight;
      const wantedTop =
        blamedBottom > wanted + viewHeight ? gapAbove(geometry.y) : wanted;
      const maxScroll = Math.max(0, section.scrollHeight - viewHeight);
      const limit = Math.min(wantedTop, maxScroll);
      const boundaries = [0, ...layout.rungs.map((rung) => gapAbove(rung.y))];
      const fitting = boundaries.filter((b) => b >= 0 && b <= limit && b + viewHeight >= blamedBottom);
      section.scrollTop = Math.round(fitting.length > 0 ? Math.max(...fitting) : limit);
    }

    wireLadderClick(
      canvas,
      () => (prepared === undefined || prepared.ctx === undefined ? undefined : prepared.layout),
      (click) => {
        // An FMEA counterexample shows a faulted copy of the circuit; its contacts are not editable.
        if (getFrame().session.activeTimeline.source === 'FMEA') return;
        handlers.onContactClick(click);
      },
    );

    function buildReorderButtons(layout: LadderLayout): void {
      const last = layout.rungs.length - 1;
      const nodes = layout.rungs.map((rung) => {
        const group = doc.createElement('div');
        group.className = 'rs-ladder__reorder-group';
        group.style.left = '8px';
        group.style.top = `${rung.y + 50}px`;
        const make = (label: string, name: string, direction: 'UP' | 'DOWN'): HTMLButtonElement => {
          const node = doc.createElement('button');
          node.type = 'button';
          node.className = 'rs-ladder__move';
          node.textContent = label;
          node.setAttribute('aria-label', `${name} rung ${rung.id}`);
          node.setAttribute('data-testid', `move-${direction.toLowerCase()}-${rung.id}`);
          node.disabled = direction === 'UP' ? rung.index === 0 : rung.index === last;
          node.addEventListener('click', () => handlers.onMoveRung(rung.id, direction));
          return node;
        };
        group.append(make('\u25B2', 'Move up', 'UP'), make('\u25BC', 'Move down', 'DOWN'));
        return group;
      });
      reorder.replaceChildren(...nodes);
    }

    wireLadderHover(canvas, tooltip, () => {
      if (prepared === undefined || prepared.ctx === undefined) return undefined;
      const frame = getFrame();
      return {
        layout: prepared.layout,
        program: frame.program,
        mapping: plantMappingFor(frame.preset.meta.id),
        state: frame.plcState,
      };
    });

    return (frame: Frame): void => {
      const dpr = Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1;
      if (
        prepared === undefined ||
        prepared.program !== frame.layoutProgram ||
        prepared.ghosts !== frame.ghosts ||
        prepared.dpr !== dpr
      ) {
        // The same mapping sizes the boxes, draws the sub-labels and drives hover (hit-testing).
        const layout = computeLadderLayout(
          frame.layoutProgram,
          plantMappingFor(frame.preset.meta.id),
          frame.ghosts,
        );
        const ctx = prepareLadderCanvas(canvas, layout, dpr);
        prepared = { program: frame.layoutProgram, ghosts: frame.ghosts, dpr, layout, ctx };
        buildReorderButtons(layout);
        stage.hidden = ctx === undefined;
        fallback.hidden = ctx !== undefined;
      }

      ilDrawer.render(activeProgram(frame.session, frame.preset), activeInvariant(frame.session, frame.preset));
      syncRungMarker(prepared.layout, prepared.ctx === undefined ? undefined : frame.clickedRungIndex);

      const cycle = frame.timeline.selectedCycle;
      summary.textContent = accessibleSummary(frame.session.activeTimeline, cycle);
      if (prepared.ctx === undefined) return;

      // Blame highlighting only while the Selected_Cycle is a Violating_Cycle (Req 7.8, 7.9).
      const blame = frame.violating ? selectBlameReport(frame.session, registry) : undefined;
      revealBlamedRung(prepared.layout, frame, blame);
      drawLadder(
        prepared.ctx,
        prepared.layout,
        frame.program,
        snapshotForCycle(frame.session.activeTimeline, cycle),
        blame,
        {
          mapping: plantMappingFor(frame.preset.meta.id),
          dpr,
          ...(frame.clickedRungIndex === undefined ? {} : { highlightedRungIndex: frame.clickedRungIndex }),
        },
      );
    };
  });
}

// ---------------------------------------------------------------------------
// CRT_Panel and Cycle_Scrubber (Requirements 9.x, 10.1, 10.11, 10.15, 1.9)
// ---------------------------------------------------------------------------

interface CrtFrame {
  readonly frame: Frame;
  readonly fuzzRunning: boolean;
}

function createCrtPanel(doc: Document, timeline: TimelineController): Panel<CrtFrame> {
  const section = doc.createElement('section');
  section.id = 'crt-panel';
  section.className = 'rs-crt';
  section.setAttribute('aria-label', 'Oscilloscope');

  return buildPanel<CrtFrame>(doc, section, 'rs-crt__fallback', () => {
    const heading = textElement(doc, 'h2', 'rs-crt__heading', 'OSCILLOSCOPE');
    const screen = doc.createElement('div');
    screen.className = 'rs-crt__screen';
    const canvas = doc.createElement('canvas');
    canvas.id = 'crt-canvas';
    canvas.className = 'rs-crt__canvas';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'Oscilloscope trace of the circuit signals');
    screen.append(canvas);

    // Cycle_Scrubber (Requirements 10.1, 10.15).
    const scrubber = doc.createElement('div');
    scrubber.className = 'rs-scrubber';
    scrubber.setAttribute('role', 'group');
    scrubber.setAttribute('aria-label', 'Cycle scrubber');
    const controls = doc.createElement('div');
    controls.className = 'rs-scrubber__controls';
    const stepBack = button(doc, 'rs-step-back', 'step-back', '\u25C0 Step', 'Step Back');
    const playToggle = button(doc, 'rs-play-toggle', 'play-toggle', 'Play', 'Play');
    const stepForward = button(doc, 'rs-step-forward', 'step-forward', 'Step \u25B6', 'Step Forward');
    controls.append(stepBack, playToggle, stepForward);
    const readout = doc.createElement('output');
    readout.id = 'rs-cycle-readout';
    readout.className = 'rs-scrubber__readout';
    readout.setAttribute('data-testid', 'cycle-readout');
    const slider = doc.createElement('input');
    slider.type = 'range';
    slider.id = 'rs-cycle-slider';
    slider.className = 'rs-scrubber__slider';
    slider.setAttribute('data-testid', 'cycle-slider');
    slider.setAttribute('aria-label', 'Selected cycle');
    slider.min = '0';
    slider.step = '1';
    scrubber.append(controls, readout, slider);

    section.append(heading, screen, scrubber);

    stepBack.addEventListener('click', () => timeline.dispatch({ type: 'STEP_BACK' }));
    stepForward.addEventListener('click', () => timeline.dispatch({ type: 'STEP_FORWARD' }));
    playToggle.addEventListener('click', () =>
      timeline.dispatch({ type: timeline.getState().playing ? 'PAUSE' : 'PLAY' }),
    );
    slider.addEventListener('input', () =>
      timeline.dispatch({ type: 'SCRUB', cycle: Number(slider.value) }),
    );

    // Click-to-scrub on the plot area (Requirement 10.11).
    canvas.addEventListener('click', (event: MouseEvent) => {
      const rect = canvas.getBoundingClientRect();
      const cssWidth = canvas.clientWidth;
      if (!(cssWidth > 0) || !(rect.width > 0)) return;
      const x = (event.clientX - rect.left) * (cssWidth / rect.width);
      const plot = computePlotRect(cssWidth, canvas.clientHeight);
      if (x < plot.left || x > plot.left + plot.width) return;
      const length = timeline.getState().length;
      const columnWidth = columnWidthFor(length + 1, plot.width);
      timeline.dispatch({
        type: 'SCRUB',
        cycle: scrubColumnFromX(x, plot.left, columnWidth, length),
      });
    });

    // A missing 2D context disables only this canvas (Requirement 1.9).
    let renderer: CrtRenderer | undefined;
    if (canvas.getContext('2d') === null) {
      screen.replaceChildren(textElement(doc, 'p', 'rs-crt__fallback', CRT_FALLBACK_MESSAGE));
    } else {
      renderer = new CrtRenderer(canvas);
      renderer.start();
    }

    return ({ frame, fuzzRunning }: CrtFrame): void => {
      const t = frame.timeline;
      const fmeaLabel = frame.session.activeTimeline.label;
      readout.textContent =
        `T = ${t.selectedCycle} / ${t.length}` +
        (frame.session.activeTimeline.source === 'FMEA' && fmeaLabel !== undefined
          ? ` | FMEA: ${fmeaLabel}`
          : '');
      slider.max = String(t.length);
      slider.value = String(t.selectedCycle);
      const empty = t.length === 0;
      stepBack.disabled = empty;
      stepForward.disabled = empty;
      playToggle.disabled = empty;
      slider.disabled = empty;
      const playLabel = t.playing ? 'Pause' : 'Play';
      playToggle.textContent = playLabel;
      playToggle.setAttribute('aria-label', playLabel);

      renderer?.update({
        program: frame.program,
        timeline: frame.session.activeTimeline,
        mapping: plantMappingFor(frame.preset.meta.id),
        invariant: frame.invariant,
        selectedCycle: t.selectedCycle,
        playing: t.playing,
        fuzzRunning,
        ...(frame.clickedTag === undefined ? {} : { highlightedChannelTag: frame.clickedTag }),
      });
    };
  });
}

// ---------------------------------------------------------------------------
// mountInstrument
// ---------------------------------------------------------------------------

/** True when only the elapsed time of the same RUNNING fuzz run changed. */
function isFuzzTickOnly(previous: SessionState, next: SessionState): boolean {
  const a = previous.fuzzTelemetry;
  const b = next.fuzzTelemetry;
  return (
    a.status === 'RUNNING' &&
    b.status === 'RUNNING' &&
    a.requestId === b.requestId &&
    previous.presetIndex === next.presetIndex &&
    previous.variant === next.variant &&
    previous.activeTimeline === next.activeTimeline &&
    previous.activeCircuit === next.activeCircuit &&
    previous.results === next.results &&
    previous.proofDelta === next.proofDelta &&
    previous.lastVerifyError === next.lastVerifyError
  );
}

/**
 * Mounts the whole instrument into `root` (the `#app` element) and starts it.
 *
 * Startup: the page selects `DEFAULT_PRESET_ID` (Variant FAULTY, falling back to the first Preset
 * when absent) and runs BFS Verify before the first render, so the counterexample timeline,
 * blame and DANGER state are visible with no click. The Selected_Cycle then starts on the last
 * cycle N of the counterexample, which is the Violating_Cycle. These startup dispatches happen
 * before any subscriber exists and before any audio call, so they trigger no cue and need no user
 * gesture; audio stays muted and no `AudioContext` is created until the Mute_Toggle is clicked.
 */
export function mountInstrument(root: HTMLElement): void {
  const doc = root.ownerDocument;
  const registry = PRESET_REGISTRY;

  const fuzzClient = new FuzzClient();
  const audio = new AudioEngine();
  const session = new SessionController(registry, { fuzzPort: fuzzClient });
  if (registry.some((preset) => preset.meta.id === DEFAULT_PRESET_ID)) {
    session.dispatch({ type: 'SELECT_PRESET', presetId: DEFAULT_PRESET_ID });
  }
  // A `#rung=` link replaces the default circuit and is verified at once; a bad link keeps the
  // default Preset and reports its first error with the line number.
  const startupHash = typeof location === 'undefined' ? '' : location.hash;
  const shared = startupHash.startsWith(SHARE_HASH_PREFIX) ? decodeShareHash(startupHash) : undefined;
  if (shared !== undefined && shared.ok) {
    session.dispatch({
      type: 'LOAD_CIRCUIT',
      program: shared.program,
      invariant: shared.invariant,
      ...(shared.presetId === undefined ? {} : { presetId: shared.presetId }),
    });
  } else {
    session.dispatch({ type: 'RUN_VERIFY' });
    const first = shared?.errors[0];
    if (first !== undefined) {
      session.dispatch({
        type: 'SHARE_LINK_ERROR',
        message: `${first.message} (line ${first.line})`,
      });
    }
  }
  const startupLength = session.getState().activeTimeline.steps.length;
  const timeline = new TimelineController(startupLength);
  // Select the violating cycle (the last cycle of the counterexample). A no-op for length 0.
  timeline.dispatch({ type: 'SCRUB', cycle: startupLength });

  /** Blame_Readout rung currently cross-highlighted on the ladder and the CRT (Req 8). */
  let clicked: { readonly rungIndex: number; readonly tag: string } | undefined;

  /** After an edit, show the violating cycle (the last one) like the startup does. */
  function showViolation(): void {
    const length = session.getState().activeTimeline.steps.length;
    if (length > 0) timeline.dispatch({ type: 'SCRUB', cycle: length });
  }

  function currentFrame(): Frame {
    const sessionState = session.getState();
    const timelineState = timeline.getState();
    const preset = registry[sessionState.presetIndex];
    if (preset === undefined) {
      throw new RangeError(`No Preset at index ${sessionState.presetIndex}.`);
    }
    const faulted = sessionState.activeTimeline.program;
    const program = faulted ?? activeProgram(sessionState, preset);
    const invariant = activeInvariant(sessionState, preset);
    const plcState = plcStateAtCycle(
      preset,
      sessionState.variant,
      sessionState.activeTimeline,
      timelineState.selectedCycle,
      program,
    );
    const circuit = faulted === undefined ? sessionState.activeCircuit : undefined;
    return {
      session: sessionState,
      timeline: timelineState,
      preset,
      program,
      invariant,
      layoutProgram: circuit?.shadow ?? program,
      ghosts: circuit?.bypassed,
      clickedRungIndex: clicked?.rungIndex,
      clickedTag: clicked?.tag,
      plcState,
      violating: isViolatingCycle(invariant, plcState),
    };
  }

  /** A fault in one panel must not stop the others (Requirement 1.9). */
  function guarded(name: string, run: () => void): void {
    try {
      run();
    } catch (error) {
      console.error(`RungScope: ${name} panel failed: ${describeError(error)}`);
    }
  }

  // --- Intents -------------------------------------------------------------

  /** Terminates the real Worker in the same command path as the session reset (Req 14.6). */
  function cancelFuzzIfRunning(): void {
    if (session.getState().fuzzTelemetry.status === 'RUNNING') fuzzClient.cancel();
  }

  let renderBezel: () => void = () => undefined;

  /** Applies a live-editor command: cancel fuzz, dispatch (which re-verifies), show the violation. */
  function edit(command: SessionCommand): void {
    cancelFuzzIfRunning();
    session.dispatch(command);
    showViolation();
  }

  /** Writes the active Circuit into the URL hash and copies the full link (Req 9.4, 9.5). */
  function copyProofLink(): void {
    const state = session.getState();
    const preset = registry[state.presetIndex];
    if (preset === undefined) return;
    const hash = encodeShareHash(
      activeProgram(state, preset),
      activeInvariant(state, preset),
      preset.meta.id,
    );
    const url = `${location.origin}${location.pathname}${location.search}${hash}`;
    history.replaceState(null, '', hash);
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (clipboard === undefined) {
      bezel?.showShareFallback(url);
      return;
    }
    clipboard.writeText(url).catch(() => bezel?.showShareFallback(url));
  }

  const bezel = (() => {
    try {
      return createBezel({
        registry,
        audioAvailable: audio.available,
        fuzzSupported: fuzzClient.supported,
        edit: {
          onReset: () => {
            cancelFuzzIfRunning();
            session.dispatch({ type: 'RESET_EDITS' });
            showViolation();
          },
          onCopyLink: copyProofLink,
        },
        callbacks: {
          // Switching Preset behaves like startup: select, run BFS Verify, and land the
          // Selected_Cycle on the Violating_Cycle, so the new Preset never shows an empty grid.
          // The reducer's SELECT_PRESET itself stays a pure reset (empty timeline).
          onSelectPreset: (presetId) => {
            cancelFuzzIfRunning();
            session.dispatch({ type: 'SELECT_PRESET', presetId });
            session.dispatch({ type: 'RUN_VERIFY' });
            showViolation();
          },
          onVerify: () => session.dispatch({ type: 'RUN_VERIFY' }),
          onFuzz: () => {
            session.requestFuzz();
          },
          onToggleFix: () => {
            cancelFuzzIfRunning();
            session.dispatch({ type: 'TOGGLE_FIX' });
          },
          // Runs synchronously inside the click handler so the AudioContext may be created
          // under the user gesture (Requirement 16.3).
          onToggleMute: () => {
            if (audio.muted) audio.unmute();
            else audio.mute();
            guarded('bezel', renderBezel);
          },
        },
      });
    } catch (error) {
      console.error(`RungScope: bezel panel failed to build: ${describeError(error)}`);
      return undefined;
    }
  })();

  const plantSection = doc.createElement('section');
  plantSection.id = 'plant-panel';
  plantSection.setAttribute('aria-label', 'Plant status');
  const plant = (() => {
    try {
      return mountPlantPanel(plantSection);
    } catch (error) {
      plantSection.className = 'rs-plant';
      plantSection.textContent = `${PANEL_FAILURE_PREFIX}${describeError(error)}`;
      return undefined;
    }
  })();

  const ladder = createLadderPanel(doc, registry, currentFrame, {
    onContactClick: (click) =>
      edit({ type: 'CYCLE_CONTACT', rungId: click.rungId, contactOrdinal: click.contactOrdinal }),
    onMoveRung: (rungId, direction) => edit({ type: 'MOVE_RUNG', rungId, direction }),
    onApplyIl: (text) => edit({ type: 'APPLY_IL', text }),
  });
  const crt = createCrtPanel(doc, timeline);
  const diag = (() => {
    try {
      return createDiagnosticStrip(doc, {
        onLoadFmeaTrace: (selection: FmeaTraceSelection) => {
          cancelFuzzIfRunning();
          session.dispatch({
            type: 'LOAD_FMEA_TRACE',
            trace: selection.trace,
            program: selection.program,
            label: selection.label,
          });
          showViolation();
        },
        onBlameRungClick: (rungIndex, tag) => {
          // Same rung again clears both highlights; another rung moves them (Req 8.3, 8.4).
          clicked = clicked?.rungIndex === rungIndex ? undefined : { rungIndex, tag };
          renderAll();
        },
      });
    } catch (error) {
      console.error(`RungScope: diagnostic strip failed to build: ${describeError(error)}`);
      return undefined;
    }
  })();

  const parts: HTMLElement[] = [];
  if (bezel !== undefined) parts.push(bezel.element);
  parts.push(plantSection, ladder.element, crt.element);
  if (diag !== undefined) parts.push(diag.element);
  root.replaceChildren(...parts);

  // --- Rendering -----------------------------------------------------------

  renderBezel = (): void => {
    bezel?.render({ state: session.getState(), muted: audio.muted });
  };

  function renderDiag(): void {
    const frame = currentFrame();
    diag?.render({
      session: frame.session,
      registry,
      selectedCycleViolating: frame.violating,
      fuzzSupported: fuzzClient.supported,
      ...(frame.clickedRungIndex === undefined ? {} : { clickedRungIndex: frame.clickedRungIndex }),
    });
  }

  function renderAll(): void {
    const frame = currentFrame();
    guarded('bezel', renderBezel);
    guarded('plant', () => {
      plant?.render({
        preset: frame.preset,
        variant: frame.session.variant,
        timeline: frame.session.activeTimeline,
        selectedCycle: frame.timeline.selectedCycle,
        program: frame.program,
        invariant: frame.invariant,
      });
    });
    guarded('ladder', () => ladder.render?.(frame));
    guarded('crt', () =>
      crt.render?.({ frame, fuzzRunning: frame.session.fuzzTelemetry.status === 'RUNNING' }),
    );
    guarded('diagnostic', renderDiag);
  }

  // --- Playback loop: requestAnimationFrame -> timeline.tick(delta) --------

  let playbackHandle: number | undefined;
  let lastFrameMs: number | undefined;

  function onPlaybackFrame(timestampMs: number): void {
    playbackHandle = undefined;
    const delta = lastFrameMs === undefined ? 0 : timestampMs - lastFrameMs;
    lastFrameMs = timestampMs;
    // The dispatch notifies `onTimeline`, which schedules the next frame while still playing.
    timeline.tick(delta);
  }

  function syncPlaybackLoop(playing: boolean): void {
    if (playing) {
      if (playbackHandle === undefined && typeof requestAnimationFrame === 'function') {
        playbackHandle = requestAnimationFrame(onPlaybackFrame);
      }
      return;
    }
    lastFrameMs = undefined;
    if (playbackHandle !== undefined) {
      cancelAnimationFrame(playbackHandle);
      playbackHandle = undefined;
    }
  }

  // --- Fuzz elapsed-time tick ----------------------------------------------

  let fuzzTimer: ReturnType<typeof setInterval> | undefined;

  function syncFuzzTimer(state: SessionState): void {
    const running = state.fuzzTelemetry.status === 'RUNNING';
    if (running && fuzzTimer === undefined) {
      fuzzTimer = setInterval(() => session.tick(), FUZZ_TICK_INTERVAL_MS);
    } else if (!running && fuzzTimer !== undefined) {
      clearInterval(fuzzTimer);
      fuzzTimer = undefined;
    }
  }

  // --- Subscriptions -------------------------------------------------------

  let lastSession = session.getState();
  let lastCycle = timeline.getState().selectedCycle;
  let lastPlaying = timeline.getState().playing;
  let lastLength = timeline.getState().length;
  let replacing = false;

  timeline.subscribe((t) => {
    syncPlaybackLoop(t.playing);
    if (replacing) {
      // The REPLACE reset is not a user step: no audio cue (Requirement 16.7 spirit).
      lastCycle = t.selectedCycle;
      lastPlaying = t.playing;
      lastLength = t.length;
      return;
    }
    if (t.selectedCycle === lastCycle && t.playing === lastPlaying && t.length === lastLength) {
      return; // Only accumulated tick time changed; nothing visible differs.
    }
    const previousCycle = lastCycle;
    lastCycle = t.selectedCycle;
    lastPlaying = t.playing;
    lastLength = t.length;

    guarded('audio', () => {
      const frame = currentFrame();
      audio.playCue(decideAudioCue(previousCycle, t.selectedCycle, frame.violating, audio.muted));
    });
    renderAll();
  });

  session.subscribe((state) => {
    const previous = lastSession;
    lastSession = state;
    syncFuzzTimer(state);

    if (state.activeTimeline !== previous.activeTimeline) {
      clicked = undefined;
      replacing = true;
      try {
        timeline.replace(state.activeTimeline.steps.length);
      } finally {
        replacing = false;
      }
      renderAll();
      return;
    }
    if (isFuzzTickOnly(previous, state)) {
      guarded('diagnostic', renderDiag);
      return;
    }
    renderAll();
  });

  wireArrowKeys(
    doc,
    () => timeline.dispatch({ type: 'STEP_FORWARD' }),
    () => timeline.dispatch({ type: 'STEP_BACK' }),
  );

  renderAll();
}
