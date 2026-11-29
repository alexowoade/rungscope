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
import type { PlcState, Program } from '../plc/index';
import { CrtRenderer, computePlotRect } from '../crt/renderer';
import { columnWidthFor } from '../crt/waveformLayout';
import { decideAudioCue } from './audioCue';
import { AudioEngine } from './audioEngine';
import { createBezel } from './bezel';
import { createDiagnosticStrip } from './diagnosticStrip';
import { FuzzClient } from './fuzzClient';
import { wireArrowKeys } from './keyboard';
import { computeLadderLayout } from './ladderLayout';
import type { LadderLayout } from './ladderLayout';
import {
  LADDER_FALLBACK_MESSAGE,
  accessibleSummary,
  drawLadder,
  prepareLadderCanvas,
  snapshotForCycle,
  wireLadderHover,
} from './ladderRenderer';
import { isViolatingCycle, plantMappingFor } from './plantMapping';
import { mountPlantPanel, plcStateAtCycle } from './plantPanel';
import { SessionController, selectBlameReport } from './session';
import type { SessionState } from './session';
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
  /** The Active_Program: `preset.faulty` or `preset.fixed` per the Variant. */
  readonly program: Program;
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

function createLadderPanel(
  doc: Document,
  registry: readonly Preset[],
  getFrame: () => Frame,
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
    stage.append(canvas, tooltip);

    // Visually hidden text alternative for the canvas (Requirement 7.11).
    const summary = doc.createElement('p');
    summary.id = 'ladder-summary';
    summary.className = 'rs-ladder__summary';
    summary.setAttribute('aria-live', 'polite');

    const fallback = textElement(doc, 'p', 'rs-ladder__fallback', LADDER_FALLBACK_MESSAGE);
    fallback.hidden = true;

    section.append(heading, stage, summary, fallback);

    interface Prepared {
      readonly program: Program;
      readonly dpr: number;
      readonly layout: LadderLayout;
      readonly ctx: CanvasRenderingContext2D | undefined;
    }
    let prepared: Prepared | undefined;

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
      if (prepared === undefined || prepared.program !== frame.program || prepared.dpr !== dpr) {
        // The same mapping sizes the boxes, draws the sub-labels and drives hover (hit-testing).
        const layout = computeLadderLayout(frame.program, plantMappingFor(frame.preset.meta.id));
        const ctx = prepareLadderCanvas(canvas, layout, dpr);
        prepared = { program: frame.program, dpr, layout, ctx };
        stage.hidden = ctx === undefined;
        fallback.hidden = ctx !== undefined;
      }

      const cycle = frame.timeline.selectedCycle;
      summary.textContent = accessibleSummary(frame.session.activeTimeline, cycle);
      if (prepared.ctx === undefined) return;

      // Blame highlighting only while the Selected_Cycle is a Violating_Cycle (Req 7.8, 7.9).
      const blame = frame.violating ? selectBlameReport(frame.session, registry) : undefined;
      drawLadder(
        prepared.ctx,
        prepared.layout,
        frame.program,
        snapshotForCycle(frame.session.activeTimeline, cycle),
        blame,
        { mapping: plantMappingFor(frame.preset.meta.id), dpr },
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
      readout.textContent = `T = ${t.selectedCycle} / ${t.length}`;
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
        invariant: frame.preset.invariant,
        selectedCycle: t.selectedCycle,
        playing: t.playing,
        fuzzRunning,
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
  session.dispatch({ type: 'RUN_VERIFY' });
  const startupLength = session.getState().activeTimeline.steps.length;
  const timeline = new TimelineController(startupLength);
  // Select the violating cycle (the last cycle of the counterexample). A no-op for length 0.
  timeline.dispatch({ type: 'SCRUB', cycle: startupLength });

  function currentFrame(): Frame {
    const sessionState = session.getState();
    const timelineState = timeline.getState();
    const preset = registry[sessionState.presetIndex];
    if (preset === undefined) {
      throw new RangeError(`No Preset at index ${sessionState.presetIndex}.`);
    }
    const program = sessionState.variant === 'FIXED' ? preset.fixed : preset.faulty;
    const plcState = plcStateAtCycle(
      preset,
      sessionState.variant,
      sessionState.activeTimeline,
      timelineState.selectedCycle,
    );
    return {
      session: sessionState,
      timeline: timelineState,
      preset,
      program,
      plcState,
      violating: isViolatingCycle(preset.invariant, plcState),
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

  const bezel = (() => {
    try {
      return createBezel({
        registry,
        audioAvailable: audio.available,
        fuzzSupported: fuzzClient.supported,
        callbacks: {
          onSelectPreset: (presetId) => {
            cancelFuzzIfRunning();
            session.dispatch({ type: 'SELECT_PRESET', presetId });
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

  const ladder = createLadderPanel(doc, registry, currentFrame);
  const crt = createCrtPanel(doc, timeline);
  const diag = (() => {
    try {
      return createDiagnosticStrip(doc);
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
