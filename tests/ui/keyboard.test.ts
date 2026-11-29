/**
 * Keyboard shortcut tests (`src/ui/keyboard.ts`).
 *
 * Validates Requirements 10.12, 10.13, 10.14. Uses plain fake objects (no DOM) because the
 * module duck-types its element checks.
 */

import { describe, expect, it } from 'vitest';

import { isTextEntryFocused, wireArrowKeys } from '../../src/ui/keyboard';

interface FakeElement {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
}

const asTarget = (el: FakeElement): EventTarget => el as unknown as EventTarget;

interface FakeKeyEvent {
  key: string;
  target: EventTarget | null;
  defaultPrevented: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  preventDefault: () => void;
  prevented: number;
}

function keyEvent(
  key: string,
  target: FakeElement | null = { tagName: 'BODY' },
  mods: Partial<Pick<FakeKeyEvent, 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey' | 'defaultPrevented'>> = {},
): FakeKeyEvent {
  const ev: FakeKeyEvent = {
    key,
    target: target === null ? null : asTarget(target),
    defaultPrevented: mods.defaultPrevented ?? false,
    ctrlKey: mods.ctrlKey ?? false,
    altKey: mods.altKey ?? false,
    metaKey: mods.metaKey ?? false,
    shiftKey: mods.shiftKey ?? false,
    prevented: 0,
    preventDefault: () => {
      ev.prevented += 1;
    },
  };
  return ev;
}

/** A minimal Document stand-in that records keydown listeners. */
function fakeRoot() {
  const listeners = new Set<(e: KeyboardEvent) => void>();
  const root = {
    addEventListener: (type: string, fn: (e: KeyboardEvent) => void): void => {
      if (type === 'keydown') listeners.add(fn);
    },
    removeEventListener: (type: string, fn: (e: KeyboardEvent) => void): void => {
      if (type === 'keydown') listeners.delete(fn);
    },
  };
  return {
    doc: root as unknown as Document,
    listeners,
    dispatch: (ev: FakeKeyEvent): void => {
      for (const fn of [...listeners]) fn(ev as unknown as KeyboardEvent);
    },
  };
}

function setup() {
  const root = fakeRoot();
  const calls: string[] = [];
  const dispose = wireArrowKeys(
    root.doc,
    () => calls.push('forward'),
    () => calls.push('back'),
  );
  return { ...root, calls, dispose };
}

describe('isTextEntryFocused (Requirement 10.14)', () => {
  it('returns false for null and non-object targets', () => {
    expect(isTextEntryFocused(null)).toBe(false);
    expect(isTextEntryFocused(undefined as unknown as EventTarget)).toBe(false);
    expect(isTextEntryFocused('input' as unknown as EventTarget)).toBe(false);
  });

  it('returns true for select and textarea, case-insensitively', () => {
    expect(isTextEntryFocused(asTarget({ tagName: 'SELECT' }))).toBe(true);
    expect(isTextEntryFocused(asTarget({ tagName: 'select' }))).toBe(true);
    expect(isTextEntryFocused(asTarget({ tagName: 'TEXTAREA' }))).toBe(true);
    expect(isTextEntryFocused(asTarget({ tagName: 'textarea' }))).toBe(true);
  });

  it.each(['text', 'search', 'email', 'number', 'password', 'url', 'tel', 'date', 'range'])(
    'returns true for <input type=%s>',
    (type) => {
      expect(isTextEntryFocused(asTarget({ tagName: 'INPUT', type }))).toBe(true);
    },
  );

  it('treats an input without a type as text entry', () => {
    expect(isTextEntryFocused(asTarget({ tagName: 'INPUT' }))).toBe(true);
  });

  it.each(['button', 'checkbox', 'color', 'file', 'image', 'reset', 'submit', 'CHECKBOX'])(
    'returns false for <input type=%s>',
    (type) => {
      expect(isTextEntryFocused(asTarget({ tagName: 'INPUT', type }))).toBe(false);
    },
  );

  it('returns true for contenteditable via isContentEditable or attribute', () => {
    expect(isTextEntryFocused(asTarget({ tagName: 'DIV', isContentEditable: true }))).toBe(true);
    expect(
      isTextEntryFocused(asTarget({ tagName: 'DIV', getAttribute: () => '' })),
    ).toBe(true);
    expect(
      isTextEntryFocused(asTarget({ tagName: 'DIV', getAttribute: () => 'true' })),
    ).toBe(true);
    expect(
      isTextEntryFocused(asTarget({ tagName: 'DIV', getAttribute: () => 'plaintext-only' })),
    ).toBe(true);
  });

  it('returns false for contenteditable="false" and ordinary elements', () => {
    expect(
      isTextEntryFocused(asTarget({ tagName: 'DIV', getAttribute: () => 'false' })),
    ).toBe(false);
    expect(
      isTextEntryFocused(asTarget({ tagName: 'DIV', getAttribute: () => null })),
    ).toBe(false);
    expect(isTextEntryFocused(asTarget({ tagName: 'BUTTON' }))).toBe(false);
    expect(isTextEntryFocused(asTarget({ tagName: 'BODY' }))).toBe(false);
    expect(isTextEntryFocused(asTarget({}))).toBe(false);
  });
});

describe('wireArrowKeys (Requirements 10.12, 10.13, 10.14)', () => {
  it('ArrowRight calls onStepForward and prevents the default', () => {
    const { dispatch, calls } = setup();
    const ev = keyEvent('ArrowRight');
    dispatch(ev);
    expect(calls).toEqual(['forward']);
    expect(ev.prevented).toBe(1);
  });

  it('ArrowLeft calls onStepBack and prevents the default', () => {
    const { dispatch, calls } = setup();
    const ev = keyEvent('ArrowLeft');
    dispatch(ev);
    expect(calls).toEqual(['back']);
    expect(ev.prevented).toBe(1);
  });

  it('handles a null target as non-text focus', () => {
    const { dispatch, calls } = setup();
    dispatch(keyEvent('ArrowRight', null));
    expect(calls).toEqual(['forward']);
  });

  it('ignores other keys without preventing default', () => {
    const { dispatch, calls } = setup();
    for (const key of ['ArrowUp', 'ArrowDown', 'Enter', ' ', 'a']) {
      const ev = keyEvent(key);
      dispatch(ev);
      expect(ev.prevented).toBe(0);
    }
    expect(calls).toEqual([]);
  });

  it.each([
    ['select', { tagName: 'SELECT' }],
    ['text input', { tagName: 'INPUT', type: 'text' }],
    ['textarea', { tagName: 'TEXTAREA' }],
    ['contenteditable', { tagName: 'DIV', isContentEditable: true }],
  ])('leaves arrow keys to a focused %s', (_name, target) => {
    const { dispatch, calls } = setup();
    for (const key of ['ArrowLeft', 'ArrowRight']) {
      const ev = keyEvent(key, target);
      dispatch(ev);
      expect(ev.prevented).toBe(0);
    }
    expect(calls).toEqual([]);
  });

  it('still handles arrows when a button or checkbox input is focused', () => {
    const { dispatch, calls } = setup();
    dispatch(keyEvent('ArrowRight', { tagName: 'BUTTON' }));
    dispatch(keyEvent('ArrowLeft', { tagName: 'INPUT', type: 'checkbox' }));
    expect(calls).toEqual(['forward', 'back']);
  });

  it.each(['ctrlKey', 'altKey', 'metaKey', 'shiftKey'] as const)(
    'ignores arrow keys held with %s',
    (mod) => {
      const { dispatch, calls } = setup();
      const ev = keyEvent('ArrowRight', { tagName: 'BODY' }, { [mod]: true });
      dispatch(ev);
      expect(calls).toEqual([]);
      expect(ev.prevented).toBe(0);
    },
  );

  it('ignores events that are already default-prevented', () => {
    const { dispatch, calls } = setup();
    const ev = keyEvent('ArrowLeft', { tagName: 'BODY' }, { defaultPrevented: true });
    dispatch(ev);
    expect(calls).toEqual([]);
    expect(ev.prevented).toBe(0);
  });

  it('dispatches each press in order', () => {
    const { dispatch, calls } = setup();
    dispatch(keyEvent('ArrowRight'));
    dispatch(keyEvent('ArrowRight'));
    dispatch(keyEvent('ArrowLeft'));
    expect(calls).toEqual(['forward', 'forward', 'back']);
  });

  it('registers one keydown listener and the returned function removes it', () => {
    const { dispatch, calls, listeners, dispose } = setup();
    expect(listeners.size).toBe(1);
    dispose();
    expect(listeners.size).toBe(0);
    const ev = keyEvent('ArrowRight');
    dispatch(ev);
    expect(calls).toEqual([]);
    expect(ev.prevented).toBe(0);
  });
});
