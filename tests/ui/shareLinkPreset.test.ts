// @vitest-environment jsdom
/**
 * Regression: opening or reloading a `#rung=` proof link must restore the link's Preset in the
 * Preset_Selector and the Plant_Mimic, not fall back to the default `thermal-interlock-race`.
 *
 * Covers links that carry `presetId`, legacy links without it (Preset inferred from the
 * circuit's tags), and edited (MODIFIED) circuits, which were the case that flipped to thermal.
 * The app, session, engine and every panel are real; jsdom only lacks canvas, Worker and rAF,
 * so minimal stand-ins are installed for exactly those.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { circuitDigest } from '../../src/plc/index';
import type { Program } from '../../src/plc/index';
import { PRESET_REGISTRY } from '../../src/presets/index';
import type { Preset } from '../../src/presets/index';
import { DEFAULT_PRESET_ID, mountInstrument } from '../../src/ui/app';
import { MIMIC_REQUIRED_TAGS, renderMimicSvg } from '../../src/ui/plantMimic';
import {
  applySessionCommand,
  createInitialSessionState,
  inferPresetIndex,
} from '../../src/ui/session';
import { SHARE_PRESET_PARAM, decodeShareHash, encodeShareHash } from '../../src/ui/shareUrl';
import { renderInvariant } from '../../src/verifier/index';

function presetById(id: string): Preset {
  const preset = PRESET_REGISTRY.find((p) => p.meta.id === id);
  if (preset === undefined) throw new Error(`no preset ${id}`);
  return preset;
}

const ESTOP = presetById('estop-timer-trap');
const CONVEYOR = presetById('dual-coil-conveyor-hazard');
const THERMAL = presetById('thermal-interlock-race');

/** The `aria-label` prefix the Plant_Mimic SVG uses for a Preset (from the real renderer). */
function mimicLabelOf(presetId: string): string {
  const svg = renderMimicSvg({
    presetId,
    state: { inputImage: {}, bits: {}, timers: {}, scan: 0 },
    violating: false,
  });
  const label = /aria-label="([^,"]+),/.exec(svg)?.[1];
  if (label === undefined) throw new Error(`no mimic label for ${presetId}`);
  return label;
}

/** The Preset's FAULTY circuit with its first two rungs swapped: a MODIFIED, non-preset circuit. */
function editedCircuit(preset: Preset): Program {
  const [first, second, ...rest] = preset.faulty.rungs;
  if (first === undefined || second === undefined) throw new Error('need two rungs');
  return { ...preset.faulty, rungs: [second, first, ...rest] };
}

beforeEach(() => {
  // No 2D context: the canvases show their fallback text; the selector and mimic are DOM.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.stubGlobal(
    'Worker',
    class {
      onmessage: unknown = null;
      onerror: unknown = null;
      postMessage(): void {}
      terminate(): void {}
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
  history.replaceState(null, '', location.pathname);
});

/** Opens the page with `hash` (a fresh mount is what a reload does) and reads the restored UI. */
function openLink(hash: string): {
  readonly selectedPreset: string;
  readonly mimicLabel: string;
  readonly digestBadge: string;
} {
  document.body.replaceChildren();
  history.replaceState(null, '', `${location.pathname}${hash}`);
  const root = document.createElement('div');
  root.id = 'app';
  document.body.appendChild(root);
  mountInstrument(root);
  const select = document.getElementById('rs-preset-select');
  const svg = document.querySelector('#plant-panel .rs-plant__mimic svg');
  const badge = document.getElementById('rs-digest-badge');
  if (!(select instanceof HTMLSelectElement) || svg === null || badge === null) {
    throw new Error('instrument did not mount the selector, mimic, and digest badge');
  }
  return {
    selectedPreset: select.value,
    mimicLabel: (svg.getAttribute('aria-label') ?? '').split(',')[0] ?? '',
    digestBadge: badge.textContent ?? '',
  };
}

describe('#rung= proof link restores the E-Stop preset (not thermal)', () => {
  it('encoding then reloading an estop-timer-trap link selects E-Stop and draws the motor mimic', () => {
    expect(DEFAULT_PRESET_ID).toBe(THERMAL.meta.id);
    const hash = encodeShareHash(ESTOP.faulty, ESTOP.invariant, ESTOP.meta.id);
    expect(hash).toContain(`&${SHARE_PRESET_PARAM}=${ESTOP.meta.id}`);

    const expected = {
      selectedPreset: ESTOP.meta.id,
      mimicLabel: mimicLabelOf(ESTOP.meta.id),
      digestBadge: `${circuitDigest(ESTOP.faulty).slice(0, 12)} FAULTY`,
    };
    const opened = openLink(hash);
    expect(opened).toEqual(expected);
    expect(opened.mimicLabel).not.toBe(mimicLabelOf(THERMAL.meta.id));
    // A reload mounts again from the same hash and must land on the same preset and mimic.
    expect(openLink(hash)).toEqual(expected);
  });

  it('an edited (MODIFIED) E-Stop circuit keeps E-Stop on load and on reload', () => {
    const program = editedCircuit(ESTOP);
    const expected = {
      selectedPreset: ESTOP.meta.id,
      mimicLabel: mimicLabelOf(ESTOP.meta.id),
      digestBadge: `${circuitDigest(program).slice(0, 12)} FAULTY`,
    };
    const withHint = encodeShareHash(program, ESTOP.invariant, ESTOP.meta.id);
    expect(openLink(withHint)).toEqual(expected);
    expect(openLink(withHint)).toEqual(expected);
    expect(document.getElementById('rs-preset-badge')?.textContent).toBe('MODIFIED');

    // A legacy link without presetId infers E-Stop from E_Stop / Motor.
    const legacy = encodeShareHash(program, ESTOP.invariant);
    expect(legacy).not.toContain(SHARE_PRESET_PARAM);
    expect(openLink(legacy)).toEqual(expected);
  });

  it('Copy Proof Link writes a hash that carries presetId and reloads to the same preset', () => {
    const first = openLink(encodeShareHash(editedCircuit(ESTOP), ESTOP.invariant));
    expect(first.selectedPreset).toBe(ESTOP.meta.id);
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    document.getElementById('rs-copy-link')?.dispatchEvent(new MouseEvent('click'));
    expect(location.hash).toContain(`&${SHARE_PRESET_PARAM}=${ESTOP.meta.id}`);
    expect(openLink(location.hash)).toEqual(first);
  });
});

describe('#rung= links for the other presets', () => {
  it.each([
    ['dual-coil-conveyor-hazard', CONVEYOR],
    ['thermal-interlock-race', THERMAL],
  ])('%s: exact, edited, and legacy links restore the selector and mimic', (id, preset) => {
    for (const program of [preset.faulty, preset.fixed, editedCircuit(preset)]) {
      for (const hint of [preset.meta.id, undefined]) {
        const opened = openLink(encodeShareHash(program, preset.invariant, hint));
        expect(opened.selectedPreset).toBe(id);
        expect(opened.mimicLabel).toBe(mimicLabelOf(id));
      }
    }
  });
});

describe('share codec: optional presetId stays backward-compatible', () => {
  it('omits presetId when none is given, so the hash equals the pre-presetId format', () => {
    const hash = encodeShareHash(ESTOP.faulty, ESTOP.invariant);
    expect(hash).toMatch(/^#rung=[A-Za-z0-9_-]*$/);
    const decoded = decodeShareHash(hash);
    expect(decoded.ok).toBe(true);
    expect(decoded.ok && decoded.presetId).toBeUndefined();
  });

  it('round-trips presetId and ignores a malformed one', () => {
    const decoded = decodeShareHash(encodeShareHash(ESTOP.faulty, ESTOP.invariant, ESTOP.meta.id));
    expect(decoded.ok && decoded.presetId).toBe(ESTOP.meta.id);
    expect(encodeShareHash(ESTOP.faulty, ESTOP.invariant, 'Bad Id!')).not.toContain(SHARE_PRESET_PARAM);
    const base = encodeShareHash(ESTOP.faulty, ESTOP.invariant);
    const bad = decodeShareHash(`${base}&${SHARE_PRESET_PARAM}=%3Cscript%3E`);
    expect(bad.ok).toBe(true);
    expect(bad.ok && bad.presetId).toBeUndefined();
  });
});

describe('inferPresetIndex', () => {
  const indexOf = (p: Preset): number => PRESET_REGISTRY.indexOf(p);
  const thermalIndex = indexOf(THERMAL);

  it.each([
    ['estop-timer-trap', ESTOP, ['E_Stop', 'Motor']],
    ['dual-coil-conveyor-hazard', CONVEYOR, ['Guard_Closed', 'Conveyor_Motor']],
    ['thermal-interlock-race', THERMAL, ['Over_Temp', 'Heater']],
  ] as const)('maps an edited circuit using %s signals to that preset, starting from thermal', (id, preset, tags) => {
    for (const tag of tags) expect(MIMIC_REQUIRED_TAGS[id]).toContain(tag);
    const program = editedCircuit(preset);
    expect(inferPresetIndex(PRESET_REGISTRY, program, preset.invariant, thermalIndex)).toBe(indexOf(preset));
  });

  it('a valid presetId hint wins; an unknown hint falls back to inference', () => {
    const program = editedCircuit(ESTOP);
    expect(inferPresetIndex(PRESET_REGISTRY, program, ESTOP.invariant, thermalIndex, CONVEYOR.meta.id)).toBe(
      indexOf(CONVEYOR),
    );
    expect(inferPresetIndex(PRESET_REGISTRY, program, ESTOP.invariant, thermalIndex, 'no-such-preset')).toBe(
      indexOf(ESTOP),
    );
  });

  it('keeps the current preset when the circuit shares no tag with any preset', () => {
    const program: Program = {
      inputs: ['A'],
      bits: ['B'],
      timers: [],
      rungs: [
        {
          id: 'r',
          network: { path: { elements: [{ type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'A' } } }] } },
          outputs: [{ op: 'OTE', target: 'B' }],
        },
      ],
    };
    const invariant = { node: 'ref', ref: { sort: 'tag', name: 'B' } } as const;
    expect(inferPresetIndex(PRESET_REGISTRY, program, invariant, thermalIndex)).toBe(thermalIndex);
  });

  it('LOAD_CIRCUIT of an edited E-Stop circuit selects E-Stop and keeps it MODIFIED', () => {
    const program = editedCircuit(ESTOP);
    let state = createInitialSessionState(PRESET_REGISTRY);
    state = applySessionCommand(state, PRESET_REGISTRY, { type: 'SELECT_PRESET', presetId: THERMAL.meta.id });
    state = applySessionCommand(state, PRESET_REGISTRY, { type: 'LOAD_CIRCUIT', program, invariant: ESTOP.invariant });
    expect(PRESET_REGISTRY[state.presetIndex]?.meta.id).toBe(ESTOP.meta.id);
    expect(state.variant).toBe('FAULTY');
    expect(state.activeCircuit?.program).toEqual(program);
    expect(renderInvariant(state.activeCircuit?.invariant ?? ESTOP.invariant)).toBe(renderInvariant(ESTOP.invariant));
  });
});
