// @vitest-environment jsdom
/**
 * App-level regressions for the Spec 3 live editor and Causal Blame cross-highlight:
 * - clicking a Blame_Readout line highlights that rung on the ladder and scrolls it into view;
 * - editing the circuit and pressing Reset restores the pristine Preset's receipt digest.
 *
 * jsdom has no canvas, Worker, layout or scrolling, so minimal stand-ins are installed. The
 * session, timeline, engine and every panel are real.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { circuitDigest } from '../../src/plc/index';
import { PRESET_REGISTRY } from '../../src/presets/index';
import { mountInstrument } from '../../src/ui/app';
import { computeLadderLayout } from '../../src/ui/ladderLayout';

const originalGetContext = HTMLCanvasElement.prototype.getContext;
let strokeRects: number[][];
let scrollCalls: Array<{ element: Element; arg: unknown }>;

function recordingContext(): CanvasRenderingContext2D {
  const props = new Map<PropertyKey, unknown>();
  return new Proxy({} as object, {
    get(_t, prop) {
      if (props.has(prop)) return props.get(prop);
      if (typeof prop === 'symbol') return undefined;
      if (prop === 'measureText') return (text: string) => ({ width: text.length * 6 });
      if (prop === 'strokeRect') return (...args: number[]) => void strokeRects.push(args);
      return () => undefined;
    },
    set(_t, prop, value) {
      props.set(prop, value);
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  strokeRects = [];
  scrollCalls = [];
  const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, id: string): unknown {
    if (id !== '2d') return null;
    let ctx = contexts.get(this);
    if (ctx === undefined) {
      ctx = recordingContext();
      contexts.set(this, ctx);
    }
    return ctx;
  } as unknown as HTMLCanvasElement['getContext'];
  Object.defineProperty(HTMLCanvasElement.prototype, 'clientWidth', { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLCanvasElement.prototype, 'clientHeight', { configurable: true, get: () => 400 });
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value(this: Element, arg?: unknown): void {
      scrollCalls.push({ element: this, arg });
    },
  });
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
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  Reflect.deleteProperty(HTMLCanvasElement.prototype, 'clientWidth');
  Reflect.deleteProperty(HTMLCanvasElement.prototype, 'clientHeight');
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function mount(): void {
  const root = document.createElement('div');
  root.id = 'app';
  document.body.append(root);
  mountInstrument(root);
}

function byTestId<T extends HTMLElement>(testId: string): T {
  const node = document.querySelector<T>(`[data-testid="${testId}"]`);
  if (node === null) throw new Error(`missing [data-testid=${testId}]`);
  return node;
}

function selectPreset(presetId: string): void {
  const select = byTestId<HTMLSelectElement>('preset-select');
  select.value = presetId;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

const badgeDigest = (): string => byTestId('digest-badge').title;
const clickableLines = (): HTMLElement[] =>
  Array.from(document.querySelectorAll<HTMLElement>('.rs-diag__blame-line--clickable'));
const marker = (): HTMLElement | null => document.querySelector<HTMLElement>('.rs-ladder__rung-marker');

describe('Causal Blame click -> ladder rung highlight and scroll', () => {
  it('highlights the blamed rung and scrolls it into view, smooth and centered', () => {
    mount(); // default preset: thermal-interlock-race, FAULTY, BFS counterexample loaded
    const lines = clickableLines();
    expect(lines.length).toBeGreaterThan(0);
    const line = lines[0] as HTMLElement;
    const rungIndex = Number(line.dataset['rungIndex']);
    const preset = PRESET_REGISTRY.find((p) => p.meta.id === 'thermal-interlock-race');
    const rung = preset?.faulty.rungs[rungIndex];
    expect(rung).toBeDefined();
    expect(marker()?.hidden).toBe(true);
    expect(scrollCalls).toHaveLength(0);

    strokeRects = [];
    line.click();

    const m = marker();
    expect(m).not.toBeNull();
    expect(m?.hidden).toBe(false);
    expect(m?.dataset['rungIndex']).toBe(String(rungIndex));
    expect(m?.dataset['rungId']).toBe(rung?.id);
    expect(byTestId('preset-select').ownerDocument.querySelector('.rs-diag__blame-line--selected')).not.toBeNull();

    // The marker sits exactly on the clicked rung's layout band, inside the ladder container.
    const layout = computeLadderLayout(preset!.faulty, [], undefined);
    const geometry = layout.rungs[rungIndex];
    expect(geometry).toBeDefined();
    expect(m?.style.top).toBe(`${(geometry?.y ?? 0) - 2}px`);
    expect(m?.style.height).toBe(`${(geometry?.height ?? 0) + 4}px`);
    expect(document.getElementById('ladder-panel')?.contains(m)).toBe(true);

    expect(scrollCalls).toHaveLength(1);
    expect(scrollCalls[0]?.element).toBe(m);
    expect(scrollCalls[0]?.arg).toEqual({ behavior: 'smooth', block: 'center' });
    // The canvas outline for the same rung is drawn too.
    expect(strokeRects.some((r) => r[1] === (geometry?.y ?? 0) - 2)).toBe(true);
  });

  it('clicking the same line again clears the highlight without scrolling', () => {
    mount();
    (clickableLines()[0] as HTMLElement).click();
    expect(scrollCalls).toHaveLength(1);
    (clickableLines()[0] as HTMLElement).click();
    expect(marker()?.hidden).toBe(true);
    expect(scrollCalls).toHaveLength(1);
  });

  it('re-renders that do not change the clicked rung do not scroll again', () => {
    mount();
    (clickableLines()[0] as HTMLElement).click();
    byTestId('step-back').click();
    expect(scrollCalls).toHaveLength(1);
  });
});

describe('Reset restores the pristine preset receipt hash', () => {
  for (const preset of PRESET_REGISTRY) {
    it(`${preset.meta.id}: move rung then Reset`, () => {
      mount();
      selectPreset(preset.meta.id);
      byTestId('verify-button').click();
      const original = badgeDigest();
      expect(original).toBe(circuitDigest(preset.faulty));

      const first = preset.faulty.rungs[0];
      byTestId<HTMLButtonElement>(`move-down-${first?.id}`).click();
      expect(badgeDigest()).not.toBe(original);
      expect(byTestId('preset-badge').textContent).toBe('MODIFIED');

      byTestId('reset-button').click();
      expect(badgeDigest()).toBe(original);
      expect(byTestId('preset-badge').textContent).toBe(preset.meta.title);
      expect(byTestId('reset-button').hidden).toBe(true);
    });
  }
});
