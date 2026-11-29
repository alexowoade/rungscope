/**
 * Keyboard shortcuts for the Timeline (Requirements 10.12, 10.13, 10.14).
 *
 * Impure module: it subscribes to DOM key events. Element checks are duck-typed (no
 * `instanceof HTMLElement`) so the helpers also work with plain objects outside a browser.
 */

/** `<input type>` values that do not take text and ignore Left/Right Arrow. */
const NON_TEXT_INPUT_TYPES: ReadonlySet<string> = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'image',
  'reset',
  'submit',
]);

interface ElementLike {
  readonly tagName?: unknown;
  readonly type?: unknown;
  readonly isContentEditable?: unknown;
  getAttribute?: (name: string) => string | null;
}

/**
 * True when keyboard focus is in an element that consumes Left/Right Arrow itself: a select,
 * a text-entry input, a textarea, or a contenteditable element (Requirement 10.14).
 */
export function isTextEntryFocused(target: EventTarget | null): boolean {
  if (target === null || typeof target !== 'object') return false;
  const el = target as ElementLike;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'SELECT' || tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = typeof el.type === 'string' ? el.type.toLowerCase() : 'text';
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  if (el.isContentEditable === true) return true;
  if (typeof el.getAttribute === 'function') {
    const attr = el.getAttribute('contenteditable');
    if (attr !== null && attr.toLowerCase() !== 'false') return true;
  }
  return false;
}

/**
 * Wires Right Arrow to `onStepForward` and Left Arrow to `onStepBack`, suppressing the browser
 * default for each handled key event (Requirements 10.12, 10.13). Events whose target is a
 * select, text input, textarea, or contenteditable element are left alone (Requirement 10.14),
 * as are events with Ctrl/Alt/Meta/Shift modifiers and events already default-prevented.
 * Returns a function that removes the listener.
 */
export function wireArrowKeys(
  root: Document,
  onStepForward: () => void,
  onStepBack: () => void,
): () => void {
  const handler = (event: KeyboardEvent): void => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    if (event.defaultPrevented) return;
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    if (isTextEntryFocused(event.target)) return;
    event.preventDefault();
    if (event.key === 'ArrowRight') onStepForward();
    else onStepBack();
  };
  root.addEventListener('keydown', handler);
  return () => {
    root.removeEventListener('keydown', handler);
  };
}
