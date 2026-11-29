// @vitest-environment jsdom
/**
 * jsdom unit tests for the Plant_Panel (`src/ui/plantPanel.ts`).
 *
 * Requirements: 5.1, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildPlantPanelModel,
  mountPlantPanel,
  plcStateAtCycle,
} from '../../src/ui/plantPanel';
import type { PlantPanelHandle, PlantPanelView } from '../../src/ui/plantPanel';
import { HAZARD_CLEAR_TEXT, HAZARD_DANGER_TEXT, plantMappingFor } from '../../src/ui/plantMapping';
import { PALETTE } from '../../src/ui/palette';
import type { SessionState } from '../../src/ui/session';
import { firstViolatingCycle, normalizeColor, REGISTRY, sessionAfter, TOGGLE_FIX, VERIFY } from './domFixtures';

const CONVEYOR = 'dual-coil-conveyor-hazard';

function viewOf(state: SessionState, selectedCycle: number): PlantPanelView {
  const preset = REGISTRY[state.presetIndex];
  if (preset === undefined) throw new Error('preset index out of range');
  return { preset, variant: state.variant, timeline: state.activeTimeline, selectedCycle };
}

interface Mounted {
  readonly root: HTMLElement;
  readonly handle: PlantPanelHandle;
}

function mount(): Mounted {
  const root = document.createElement('section');
  document.body.appendChild(root);
  return { root, handle: mountPlantPanel(root) };
}

function rows(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('.rs-plant__row'));
}

function banner(root: HTMLElement): HTMLElement {
  const node = root.querySelector<HTMLElement>('.rs-plant__banner');
  if (node === null) throw new Error('missing banner');
  return node;
}

beforeEach(() => {
  document.body.replaceChildren();
});

describe('mountPlantPanel skeleton', () => {
  it('adds the rs-plant class, a PLANT STATUS title, a status banner and an indicator list', () => {
    const { root } = mount();
    expect(root.classList.contains('rs-plant')).toBe(true);
    expect(root.querySelector('.rs-plant__title')?.textContent).toBe('PLANT STATUS');
    const b = banner(root);
    expect(b.getAttribute('role')).toBe('status');
    expect(b.getAttribute('aria-live')).toBe('polite');
    expect(root.querySelector('.rs-plant__list')?.getAttribute('aria-label')).toBe(
      'Plant indicators',
    );
  });
});

describe('indicator rows (Req 5.1, 5.4, 5.9)', () => {
  it('renders one row per mapping entry, in mapping order, with equipment name and state word', () => {
    const { root, handle } = mount();
    const state = sessionAfter();
    handle.render(viewOf(state, 0));

    const mapping = plantMappingFor(CONVEYOR);
    const rendered = rows(root);
    expect(rendered).toHaveLength(mapping.length);
    expect(rendered.map((r) => r.dataset['tag'])).toEqual(mapping.map((m) => m.tag));
    expect(rendered.map((r) => r.querySelector('.rs-plant__name')?.textContent)).toEqual(
      mapping.map((m) => m.label),
    );

    // At T=0 every input and bit is 0, so each row shows its "off" word.
    expect(rendered.map((r) => r.querySelector('.rs-plant__state')?.textContent)).toEqual(
      mapping.map((m) => m.offWord),
    );
    for (const row of rendered) {
      expect(row.dataset['value']).toBe('0');
      expect(row.classList.contains('rs-plant__row--off')).toBe(true);
      expect(row.querySelector('.rs-plant__lamp')?.getAttribute('aria-hidden')).toBe('true');
    }
  });

  it('names the required equipment for each preset', () => {
    const expected: Readonly<Record<string, readonly string[]>> = {
      'dual-coil-conveyor-hazard': ['Safety Gate', 'Conveyor Motor'],
      'thermal-interlock-race': ['Over-Temp Sensor', 'Heater', 'Flow Valve'],
      'estop-timer-trap': ['E-Stop'],
    };
    for (const preset of REGISTRY) {
      const { root, handle } = mount();
      const state = sessionAfter({ type: 'SELECT_PRESET', presetId: preset.meta.id });
      handle.render(viewOf(state, 0));
      const names = rows(root).map((r) => r.querySelector('.rs-plant__name')?.textContent ?? '');
      for (const name of expected[preset.meta.id] ?? []) {
        expect(names).toContain(name);
      }
    }
  });

  it('carries state in text at the violating cycle: danger rows read "DANGER: <word>"', () => {
    const { root, handle } = mount();
    const state = sessionAfter(VERIFY);
    const t = firstViolatingCycle(state);
    handle.render(viewOf(state, t));

    const rendered = rows(root);
    const dangerRows = rendered.filter((r) => r.dataset['danger'] === 'true');
    expect(dangerRows.length).toBeGreaterThan(0);
    for (const row of rendered) {
      const text = row.querySelector('.rs-plant__state')?.textContent ?? '';
      if (row.dataset['danger'] === 'true') {
        expect(text.startsWith(`${HAZARD_DANGER_TEXT}: `)).toBe(true);
        expect(row.classList.contains('rs-plant__row--danger')).toBe(true);
      } else {
        expect(text).not.toContain(HAZARD_DANGER_TEXT);
        expect(row.classList.contains('rs-plant__row--danger')).toBe(false);
      }
    }
  });

  it('re-render replaces rows rather than appending', () => {
    const { root, handle } = mount();
    const state = sessionAfter(VERIFY);
    handle.render(viewOf(state, 1));
    handle.render(viewOf(state, 1));
    expect(rows(root)).toHaveLength(plantMappingFor(CONVEYOR).length);
  });
});

describe('Hazard_Banner (Req 5.5, 5.6, 5.7, 5.8)', () => {
  it('shows DANGER, the preset consequence, and fault red on a violating cycle', () => {
    const { root, handle } = mount();
    const state = sessionAfter(VERIFY);
    const preset = REGISTRY[0];
    if (preset === undefined) throw new Error('registry empty');
    handle.render(viewOf(state, firstViolatingCycle(state)));

    const b = banner(root);
    const heading = b.querySelector<HTMLElement>('.rs-plant__banner-heading');
    expect(heading?.textContent).toBe('DANGER');
    expect(heading?.style.color).toBe(normalizeColor(document, PALETTE.fault));
    expect(b.querySelector('.rs-plant__banner-detail')?.textContent).toBe(preset.meta.consequence);
    expect(b.dataset['hazard']).toBe('danger');
    expect(b.classList.contains('rs-plant__banner--danger')).toBe(true);
  });

  it('shows no DANGER banner on a safe cycle (T=0, and on the fixed variant)', () => {
    const { root, handle } = mount();

    handle.render(viewOf(sessionAfter(VERIFY), 0));
    let b = banner(root);
    expect(b.querySelector('.rs-plant__banner-heading')?.textContent).toBe(HAZARD_CLEAR_TEXT);
    expect(b.querySelector('.rs-plant__banner-detail')?.textContent).toBe('');
    expect(b.dataset['hazard']).toBe('clear');
    expect(b.classList.contains('rs-plant__banner--danger')).toBe(false);
    expect(
      b.querySelector<HTMLElement>('.rs-plant__banner-heading')?.style.color,
    ).toBe(normalizeColor(document, PALETTE.phosphor));
    expect(root.textContent).not.toContain('DANGER:');

    // The fixed replay holds the invariant at every cycle: no banner at any T.
    const fixed = sessionAfter(VERIFY, TOGGLE_FIX);
    for (let t = 0; t <= fixed.activeTimeline.steps.length; t++) {
      handle.render(viewOf(fixed, t));
      b = banner(root);
      expect(b.dataset['hazard']).toBe('clear');
      expect(b.querySelector('.rs-plant__banner-heading')?.textContent).toBe(HAZARD_CLEAR_TEXT);
    }
  });

  it('switches the banner back to clear when the scrubber returns to a safe cycle', () => {
    const { root, handle } = mount();
    const state = sessionAfter(VERIFY);
    handle.render(viewOf(state, firstViolatingCycle(state)));
    expect(banner(root).dataset['hazard']).toBe('danger');
    handle.render(viewOf(state, 0));
    expect(banner(root).dataset['hazard']).toBe('clear');
  });
});

describe('cycle clamping (Req 5.4)', () => {
  it('clamps a selected cycle above N to the last step and below 0 to the initial state', () => {
    const state = sessionAfter(VERIFY);
    const preset = REGISTRY[0];
    if (preset === undefined) throw new Error('registry empty');
    const timeline = state.activeTimeline;
    const n = timeline.steps.length;
    expect(n).toBeGreaterThan(0);

    const atN = plcStateAtCycle(preset, 'FAULTY', timeline, n);
    expect(atN).toBe(timeline.steps[n - 1]?.state);
    expect(plcStateAtCycle(preset, 'FAULTY', timeline, n + 100)).toBe(atN);
    expect(plcStateAtCycle(preset, 'FAULTY', timeline, Number.POSITIVE_INFINITY)).toBe(atN);

    const initial = plcStateAtCycle(preset, 'FAULTY', timeline, 0);
    expect(plcStateAtCycle(preset, 'FAULTY', timeline, -3)).toEqual(initial);
    expect(plcStateAtCycle(preset, 'FAULTY', timeline, Number.NaN)).toEqual(initial);
  });

  it('renders the same panel for an out-of-range cycle as for the nearest in-range one', () => {
    const { root, handle } = mount();
    const state = sessionAfter(VERIFY);
    const n = state.activeTimeline.steps.length;

    handle.render(viewOf(state, n));
    const atN = root.innerHTML;
    handle.render(viewOf(state, n + 7));
    expect(root.innerHTML).toBe(atN);

    handle.render(viewOf(state, 0));
    const at0 = root.innerHTML;
    handle.render(viewOf(state, -7));
    expect(root.innerHTML).toBe(at0);
  });

  it('uses the initial state at every cycle of an empty timeline', () => {
    const state = sessionAfter();
    const model0 = buildPlantPanelModel(viewOf(state, 0));
    const model5 = buildPlantPanelModel(viewOf(state, 5));
    expect(model5).toEqual(model0);
    expect(model0.banner.violating).toBe(false);
  });
});
