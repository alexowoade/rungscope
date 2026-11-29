// @vitest-environment jsdom
/**
 * jsdom unit tests for the Bezel_Bar panel (`src/ui/bezel.ts`).
 *
 * Requirements: 2.1, 2.6, 2.7, 3.2, 16.2, 16.3, 16.11, 17.1, 17.14
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUDIO_UNAVAILABLE_TITLE,
  createBezel,
  EXPORT_JSON_LABEL,
  EXPORT_MARKDOWN_LABEL,
  FIX_LABEL_FAULTY,
  FIX_LABEL_FIXED,
  FUZZ_LABEL,
  FUZZ_UNAVAILABLE_TITLE,
  VERIFY_LABEL,
} from '../../src/ui/bezel';
import type { BezelCallbacks, BezelPanel, ObjectUrlApi } from '../../src/ui/bezel';
import { bezelText, digestBadgeText } from '../../src/ui/session';
import type { SessionState } from '../../src/ui/session';
import { circuitDigest } from '../../src/plc/index';
import { REGISTRY, selectPreset, sessionAfter, TOGGLE_FIX, VERIFY } from './domFixtures';

interface Harness {
  readonly panel: BezelPanel;
  readonly callbacks: {
    [K in keyof BezelCallbacks]: ReturnType<typeof vi.fn<BezelCallbacks[K]>>;
  };
  readonly created: Blob[];
  readonly revoked: string[];
}

function mount(options: { audioAvailable?: boolean; fuzzSupported?: boolean } = {}): Harness {
  const created: Blob[] = [];
  const revoked: string[] = [];
  const urlApi: ObjectUrlApi = {
    createObjectURL: (blob) => {
      created.push(blob);
      return `blob:rungscope/${created.length}`;
    },
    revokeObjectURL: (url) => {
      revoked.push(url);
    },
  };
  const callbacks = {
    onSelectPreset: vi.fn<BezelCallbacks['onSelectPreset']>(),
    onVerify: vi.fn<BezelCallbacks['onVerify']>(),
    onFuzz: vi.fn<BezelCallbacks['onFuzz']>(),
    onToggleFix: vi.fn<BezelCallbacks['onToggleFix']>(),
    onToggleMute: vi.fn<BezelCallbacks['onToggleMute']>(),
  };
  const panel = createBezel({
    registry: REGISTRY,
    callbacks,
    audioAvailable: options.audioAvailable ?? true,
    fuzzSupported: options.fuzzSupported ?? true,
    urlApi,
  });
  document.body.appendChild(panel.element);
  return { panel, callbacks, created, revoked };
}

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`missing #${id}`);
  return node as T;
}

function renderState(h: Harness, state: SessionState, muted = true): void {
  h.panel.render({ state, muted });
}

let anchors: { href: string; download: string }[];

beforeEach(() => {
  document.body.replaceChildren();
  anchors = [];
  // jsdom does not implement navigation; record the anchor instead of following it.
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    anchors.push({ href: this.href, download: this.download });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Preset_Selector (Req 2.1)', () => {
  it('lists every registry preset in registry order, labeled by meta.title', () => {
    const h = mount();
    const select = byId<HTMLSelectElement>('rs-preset-select');
    const options = Array.from(select.options);
    expect(options.map((o) => o.value)).toEqual(REGISTRY.map((p) => p.meta.id));
    expect(options.map((o) => o.textContent)).toEqual(REGISTRY.map((p) => p.meta.title));
    expect(document.querySelector('label[for="rs-preset-select"]')?.textContent).toBe('Preset');
    h.panel.destroy();
  });

  it('forwards a selection change to onSelectPreset and reflects the session preset on render', () => {
    const h = mount();
    const select = byId<HTMLSelectElement>('rs-preset-select');
    const target = REGISTRY[2];
    if (target === undefined) throw new Error('registry too short');
    select.value = target.meta.id;
    select.dispatchEvent(new Event('change'));
    expect(h.callbacks.onSelectPreset).toHaveBeenCalledWith(target.meta.id);

    renderState(h, sessionAfter(selectPreset(REGISTRY[1]?.meta.id ?? '')));
    expect(select.value).toBe(REGISTRY[1]?.meta.id);
  });
});

describe('action buttons and Fix_Toggle (Req 2.6, 2.7)', () => {
  it('shows the Verify, Fuzz and Fix labels and forwards clicks', () => {
    const h = mount();
    renderState(h, sessionAfter());
    const verify = byId<HTMLButtonElement>('rs-verify-button');
    const fuzz = byId<HTMLButtonElement>('rs-fuzz-button');
    const fix = byId<HTMLButtonElement>('rs-fix-toggle');
    expect(verify.textContent).toBe(VERIFY_LABEL);
    expect(fuzz.textContent).toBe(FUZZ_LABEL);
    expect(fix.textContent).toBe(FIX_LABEL_FAULTY);

    verify.click();
    fuzz.click();
    fix.click();
    expect(h.callbacks.onVerify).toHaveBeenCalledTimes(1);
    expect(h.callbacks.onFuzz).toHaveBeenCalledTimes(1);
    expect(h.callbacks.onToggleFix).toHaveBeenCalledTimes(1);
  });

  it('swaps the Fix_Toggle label and data-variant between FAULTY and FIXED', () => {
    const h = mount();
    const fix = byId<HTMLButtonElement>('rs-fix-toggle');

    renderState(h, sessionAfter());
    expect(fix.textContent).toBe('Apply Interlock Fix');
    expect(fix.getAttribute('data-variant')).toBe('FAULTY');

    renderState(h, sessionAfter(TOGGLE_FIX));
    expect(fix.textContent).toBe(FIX_LABEL_FIXED);
    expect(fix.textContent).toBe('Restore Faulty');
    expect(fix.getAttribute('data-variant')).toBe('FIXED');

    renderState(h, sessionAfter(TOGGLE_FIX, TOGGLE_FIX));
    expect(fix.textContent).toBe('Apply Interlock Fix');
  });
});

describe('hazard/fix text (Req 2.9)', () => {
  it('shows only the hazard while FAULTY and hazard plus fix while FIXED', () => {
    const h = mount();
    const text = byId<HTMLElement>('rs-hazard-text');
    const preset = REGISTRY[0];
    if (preset === undefined) throw new Error('registry empty');

    renderState(h, sessionAfter());
    expect(text.textContent).toBe(bezelText(preset, 'FAULTY'));
    expect(text.textContent).toContain(preset.meta.hazard);
    expect(text.textContent).not.toContain(preset.meta.fix);
    expect(text.getAttribute('data-variant')).toBe('FAULTY');

    renderState(h, sessionAfter(TOGGLE_FIX));
    expect(text.textContent).toContain(preset.meta.hazard);
    expect(text.textContent).toContain(preset.meta.fix);
    expect(text.getAttribute('data-variant')).toBe('FIXED');
  });
});

describe('Fuzz_Button state (Req 14.7, 14.9)', () => {
  it('is enabled when idle and disabled while a fuzz run is RUNNING', () => {
    const h = mount();
    const fuzz = byId<HTMLButtonElement>('rs-fuzz-button');

    renderState(h, sessionAfter());
    expect(fuzz.disabled).toBe(false);

    renderState(h, sessionAfter({ type: 'BEGIN_FUZZ', requestId: 'r1', nowMs: 0 }));
    expect(fuzz.disabled).toBe(true);

    // A new preset selection cancels the run, so the button is enabled again.
    renderState(
      h,
      sessionAfter(
        { type: 'BEGIN_FUZZ', requestId: 'r1', nowMs: 0 },
        selectPreset(REGISTRY[1]?.meta.id ?? ''),
      ),
    );
    expect(fuzz.disabled).toBe(false);
  });

  it('is disabled with an explanatory title when module Workers are unsupported', () => {
    const h = mount({ fuzzSupported: false });
    renderState(h, sessionAfter());
    const fuzz = byId<HTMLButtonElement>('rs-fuzz-button');
    expect(fuzz.disabled).toBe(true);
    expect(fuzz.title).toBe(FUZZ_UNAVAILABLE_TITLE);
  });
});

describe('Export_Buttons (Req 17.1, 17.14)', () => {
  it('has the two labels and is disabled until a result exists for the preset and variant', () => {
    const h = mount();
    const json = byId<HTMLButtonElement>('rs-export-json');
    const md = byId<HTMLButtonElement>('rs-export-markdown');
    expect(json.textContent).toBe(EXPORT_JSON_LABEL);
    expect(md.textContent).toBe(EXPORT_MARKDOWN_LABEL);

    renderState(h, sessionAfter());
    expect(json.disabled).toBe(true);
    expect(md.disabled).toBe(true);

    renderState(h, sessionAfter(VERIFY));
    expect(json.disabled).toBe(false);
    expect(md.disabled).toBe(false);
  });

  it('is disabled again after selecting another preset that has no result', () => {
    const h = mount();
    renderState(h, sessionAfter(VERIFY, selectPreset(REGISTRY[1]?.meta.id ?? '')));
    expect(byId<HTMLButtonElement>('rs-export-json').disabled).toBe(true);
    expect(byId<HTMLButtonElement>('rs-export-markdown').disabled).toBe(true);
  });

  it('does nothing when a disabled export button is activated', () => {
    const h = mount();
    renderState(h, sessionAfter());
    byId<HTMLButtonElement>('rs-export-json').click();
    expect(h.created).toHaveLength(0);
    expect(anchors).toHaveLength(0);
  });

  it('downloads JSON through a Blob object URL with its media type, then revokes the URL', async () => {
    const h = mount();
    const state = sessionAfter(VERIFY);
    renderState(h, state);
    byId<HTMLButtonElement>('rs-export-json').click();

    const preset = REGISTRY[0];
    if (preset === undefined) throw new Error('registry empty');
    const digest12 = circuitDigest(preset.faulty).slice(0, 12);

    expect(h.created).toHaveLength(1);
    const blob = h.created[0];
    expect(blob?.type).toBe('application/json');
    expect(anchors).toEqual([
      {
        href: 'blob:rungscope/1',
        download: `rungscope-receipt-${preset.meta.id}-faulty-${digest12}.json`,
      },
    ]);
    expect(h.revoked).toEqual(['blob:rungscope/1']);

    const parsed: unknown = JSON.parse((await blob?.text()) ?? '');
    expect(parsed).toMatchObject({
      presetId: preset.meta.id,
      variant: 'FAULTY',
      circuitDigest: circuitDigest(preset.faulty),
    });
    // The temporary anchor is removed from the document after the click.
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('downloads Markdown with the text/markdown media type and a .md name', async () => {
    const h = mount();
    renderState(h, sessionAfter(VERIFY));
    byId<HTMLButtonElement>('rs-export-markdown').click();

    expect(h.created).toHaveLength(1);
    expect(h.created[0]?.type).toBe('text/markdown');
    expect(anchors).toHaveLength(1);
    expect(anchors[0]?.download).toMatch(/^rungscope-receipt-.+-faulty-[0-9a-f]{12}\.md$/);
    expect(h.revoked).toEqual(['blob:rungscope/1']);
    expect(((await h.created[0]?.text()) ?? '').length).toBeGreaterThan(0);
  });

  it('names a FIXED export with the fixed variant and the fixed program digest', () => {
    const h = mount();
    renderState(h, sessionAfter(VERIFY, TOGGLE_FIX));
    byId<HTMLButtonElement>('rs-export-json').click();
    const preset = REGISTRY[0];
    if (preset === undefined) throw new Error('registry empty');
    expect(anchors[0]?.download).toBe(
      `rungscope-receipt-${preset.meta.id}-fixed-${circuitDigest(preset.fixed).slice(0, 12)}.json`,
    );
  });
});

describe('Mute_Toggle (Req 16.2, 16.3, 16.11)', () => {
  it('starts muted: "Sound: OFF" with aria-pressed="false"', () => {
    const h = mount();
    renderState(h, sessionAfter(), true);
    const mute = byId<HTMLButtonElement>('rs-mute-toggle');
    expect(mute.textContent).toBe('Sound: OFF');
    expect(mute.getAttribute('aria-pressed')).toBe('false');
    expect(mute.disabled).toBe(false);
  });

  it('shows "Sound: ON" with aria-pressed="true" when unmuted', () => {
    const h = mount();
    renderState(h, sessionAfter(), false);
    const mute = byId<HTMLButtonElement>('rs-mute-toggle');
    expect(mute.textContent).toBe('Sound: ON');
    expect(mute.getAttribute('aria-pressed')).toBe('true');
  });

  it('is disabled with the "Audio unavailable" title when audio is unsupported', () => {
    const h = mount({ audioAvailable: false });
    renderState(h, sessionAfter());
    const mute = byId<HTMLButtonElement>('rs-mute-toggle');
    expect(mute.disabled).toBe(true);
    expect(mute.title).toBe(AUDIO_UNAVAILABLE_TITLE);
    expect(mute.title).toBe('Audio unavailable');
    mute.click();
    expect(h.callbacks.onToggleMute).not.toHaveBeenCalled();
  });

  it('invokes onToggleMute synchronously inside the click, so an AudioContext can be created there', () => {
    const events: string[] = [];
    const h = mount();
    h.callbacks.onToggleMute.mockImplementation(() => {
      events.push('audio-context-created-or-resumed');
    });
    renderState(h, sessionAfter());
    const mute = byId<HTMLButtonElement>('rs-mute-toggle');
    mute.addEventListener('click', () => events.push('click-listener-after-bezel'));
    mute.click();
    events.push('click-returned');
    expect(events).toEqual([
      'audio-context-created-or-resumed',
      'click-listener-after-bezel',
      'click-returned',
    ]);
    expect(h.callbacks.onToggleMute).toHaveBeenCalledTimes(1);
  });
});

describe('Digest_Badge (Req 3.2)', () => {
  it('shows 12 digest characters and the variant, with the full digest as title and accessible name', () => {
    const h = mount();
    const badge = byId<HTMLElement>('rs-digest-badge');
    const preset = REGISTRY[0];
    if (preset === undefined) throw new Error('registry empty');

    renderState(h, sessionAfter());
    const faulty = digestBadgeText(preset.faulty, 'FAULTY');
    expect(badge.textContent).toBe(`${circuitDigest(preset.faulty).slice(0, 12)} FAULTY`);
    expect(badge.textContent).toBe(faulty.text);
    expect(badge.title).toBe(circuitDigest(preset.faulty));
    expect(badge.title).toHaveLength(64);
    expect(badge.getAttribute('aria-label')).toBe(circuitDigest(preset.faulty));
    expect(badge.getAttribute('data-variant')).toBe('FAULTY');
  });

  it('updates to the fixed program digest after the toggle and to the new preset on selection', () => {
    const h = mount();
    const badge = byId<HTMLElement>('rs-digest-badge');
    const first = REGISTRY[0];
    const second = REGISTRY[1];
    if (first === undefined || second === undefined) throw new Error('registry too short');

    renderState(h, sessionAfter(TOGGLE_FIX));
    expect(badge.textContent).toBe(`${circuitDigest(first.fixed).slice(0, 12)} FIXED`);
    expect(badge.title).toBe(circuitDigest(first.fixed));
    expect(badge.getAttribute('data-variant')).toBe('FIXED');

    renderState(h, sessionAfter(selectPreset(second.meta.id)));
    expect(badge.textContent).toBe(`${circuitDigest(second.faulty).slice(0, 12)} FAULTY`);
  });
});

describe('destroy', () => {
  it('removes the bar and stops forwarding events', () => {
    const h = mount();
    const verify = byId<HTMLButtonElement>('rs-verify-button');
    h.panel.destroy();
    expect(document.getElementById('rs-bezel')).toBeNull();
    verify.click();
    expect(h.callbacks.onVerify).not.toHaveBeenCalled();
  });
});
