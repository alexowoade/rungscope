/**
 * Bezel_Bar DOM panel (impure shell): Preset_Selector, Verify_Button, Fuzz_Button, Fix_Toggle,
 * Export_Buttons, Mute_Toggle, Digest_Badge and the hazard/fix text.
 *
 * Every displayed string and every enabled/disabled decision comes from the pure selectors in
 * `session.ts` (`bezelText`, `digestBadgeText`, `isFuzzButtonDisabled`, `isExportDisabled`),
 * `audioCue.muteLabel`, and `receiptFormatter.ts`. This module only copies them into the DOM and
 * forwards clicks to injected callbacks; it never imports the fuzz client, audio engine, or
 * worker, and never runs the engine itself.
 *
 * Requirements: 2.1, 2.6, 2.7, 2.9, 3.1-3.4, 14.7, 16.2, 16.3, 16.11, 17.1, 17.2, 17.13, 17.14
 *
 * ---------------------------------------------------------------------------------------------
 * DOM contract (the design is silent on element ids/classes; src/style.css should target these)
 *
 *   <header id="rs-bezel" class="rs-bezel" data-testid="bezel" aria-label="Instrument bezel">
 *     <div class="rs-bezel__top">                    top row: masthead left, status + export right
 *       <div class="rs-bezel__masthead">
 *         <h1 id="rs-app-title" class="rs-bezel__title" data-testid="app-title">RungScope</h1>
 *         <p id="rs-app-tagline" class="rs-bezel__tagline" data-testid="app-tagline">APP_TAGLINE</p>
 *       <div class="rs-bezel__group rs-bezel__group--status"> ... (see below)
 *       <div class="rs-bezel__group rs-bezel__group--export"> ... (see below)
 *     <div class="rs-bezel__group rs-bezel__group--preset">
 *       <label class="rs-bezel__label" for="rs-preset-select">Preset</label>
 *       <select id="rs-preset-select" class="rs-bezel__select" data-testid="preset-select">
 *         <option value="<Preset.meta.id>"><Preset.meta.title></option> ...
 *     <div class="rs-bezel__group rs-bezel__group--actions">
 *       <button id="rs-verify-button"  class="rs-bezel__button rs-bezel__button--verify"
 *               data-testid="verify-button">Verify (BFS)</button>
 *       <button id="rs-fuzz-button"    class="rs-bezel__button rs-bezel__button--fuzz"
 *               data-testid="fuzz-button">Adversarial Fuzz (Live Shrink)</button>
 *       <button id="rs-fix-toggle"     class="rs-bezel__button rs-bezel__button--fix"
 *               data-testid="fix-toggle" data-variant="FAULTY|FIXED">
 *               Apply Interlock Fix | Restore Faulty</button>
 *     <div class="rs-bezel__group rs-bezel__group--export">
 *       <button id="rs-export-json"     class="rs-bezel__button rs-bezel__button--export"
 *               data-testid="export-json">Export Receipt (JSON)</button>
 *       <button id="rs-export-markdown" class="rs-bezel__button rs-bezel__button--export"
 *               data-testid="export-markdown">Export Receipt (Markdown)</button>
 *     <div class="rs-bezel__group rs-bezel__group--status">
 *       <button id="rs-mute-toggle" class="rs-bezel__button rs-bezel__button--mute"
 *               data-testid="mute-toggle" aria-pressed="true|false">Sound: OFF | Sound: ON</button>
 *       <span id="rs-digest-badge" class="rs-bezel__digest" data-testid="digest-badge"
 *             data-variant="FAULTY|FIXED" role="note" title="<64-char digest>"
 *             aria-label="<64-char digest>"><12-char digest> FAULTY|FIXED</span>
 *     <div class="rs-bezel__hazard-row">
 *       <p id="rs-hazard-text" class="rs-bezel__hazard" data-testid="hazard-text"
 *          data-variant="FAULTY|FIXED" aria-live="polite">
 *          <meta.hazard>[\n<meta.fix> while FIXED]</p>
 *       <p id="rs-hazard-gloss" class="rs-bezel__gloss rs-gloss" data-testid="bezel-gloss">
 *          BEZEL_GLOSS_TEXT (meanings of "rung" and "scan"; inline after the hazard text)</p>
 *
 * Notes for CSS: `.rs-bezel__hazard` holds a newline between hazard and fix text and sets
 * `white-space: pre-line` inline; disabled controls carry the native `disabled` attribute, so
 * style them with `:disabled`. `aria-pressed` on the mute toggle is "true" while sound is ON.
 * ---------------------------------------------------------------------------------------------
 */

import type { Preset } from '../presets/index';
import { muteLabel } from './audioCue';
import { APP_TAGLINE, APP_TITLE, BEZEL_GLOSS_TEXT } from './glossary';
import {
  activeProgram,
  activeResultKey,
  bezelText,
  digestBadgeText,
  isExportDisabled,
  isFuzzButtonDisabled,
  presetBadgeText,
} from './session';
import type { SessionState, Variant } from './session';
import {
  buildExportedReceipt,
  formatReceiptJson,
  formatReceiptMarkdown,
  receiptFileBaseName,
} from './receiptFormatter';

/** Element ids, exported so the app shell, tests, and CSS agree on one spelling. */
export const BEZEL_IDS = {
  root: 'rs-bezel',
  presetSelect: 'rs-preset-select',
  verifyButton: 'rs-verify-button',
  fuzzButton: 'rs-fuzz-button',
  fixToggle: 'rs-fix-toggle',
  exportJson: 'rs-export-json',
  exportMarkdown: 'rs-export-markdown',
  muteToggle: 'rs-mute-toggle',
  digestBadge: 'rs-digest-badge',
  hazardText: 'rs-hazard-text',
  presetBadge: 'rs-preset-badge',
  resetButton: 'rs-reset-button',
  copyLink: 'rs-copy-link',
  shareFallback: 'rs-share-fallback',
  title: 'rs-app-title',
  tagline: 'rs-app-tagline',
  hazardGloss: 'rs-hazard-gloss',
} as const;

export const COPY_LINK_LABEL = 'Copy Proof Link';
export const RESET_LABEL = 'Reset';

export const VERIFY_LABEL = 'Verify (BFS)';
export const FUZZ_LABEL = 'Adversarial Fuzz (Live Shrink)';
export const FIX_LABEL_FAULTY = 'Apply Interlock Fix';
export const FIX_LABEL_FIXED = 'Restore Faulty';
export const EXPORT_JSON_LABEL = 'Export Receipt (JSON)';
export const EXPORT_MARKDOWN_LABEL = 'Export Receipt (Markdown)';
export const AUDIO_UNAVAILABLE_TITLE = 'Audio unavailable';
export const FUZZ_UNAVAILABLE_TITLE =
  'Fuzzing unavailable: module Web Workers are not supported';

/** Fix_Toggle label for a Variant (Requirements 2.6, 2.7). */
export function fixToggleLabel(variant: Variant): string {
  return variant === 'FAULTY' ? FIX_LABEL_FAULTY : FIX_LABEL_FIXED;
}

// ---------------------------------------------------------------------------
// Download helper (Requirement 17.14)
// ---------------------------------------------------------------------------

/** The two `URL` statics the download needs; injectable so tests can observe them. */
export interface ObjectUrlApi {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
}

const defaultObjectUrlApi: ObjectUrlApi = {
  createObjectURL: (blob) => URL.createObjectURL(blob),
  revokeObjectURL: (url) => URL.revokeObjectURL(url),
};

/**
 * Downloads `text` as `fileName` through a Blob object URL with the given media type, and revokes
 * the object URL right after the download has been started by the anchor click.
 */
export function downloadTextFile(
  doc: Document,
  fileName: string,
  text: string,
  mediaType: string,
  urlApi: ObjectUrlApi = defaultObjectUrlApi,
): void {
  const url = urlApi.createObjectURL(new Blob([text], { type: mediaType }));
  try {
    const anchor = doc.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    anchor.style.display = 'none';
    doc.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    urlApi.revokeObjectURL(url);
  }
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

/** Intents forwarded to the app shell; the bezel holds no session or audio logic. */
export interface BezelCallbacks {
  onSelectPreset(presetId: string): void;
  onVerify(): void;
  onFuzz(): void;
  onToggleFix(): void;
  /** Invoked synchronously inside the click handler, so `AudioContext` may be created (Req 16.3). */
  onToggleMute(): void;
}

/** Live-editor intents; kept apart from `BezelCallbacks` so that interface stays unchanged. */
export interface BezelEditCallbacks {
  /** Restores the Preset Circuit (the Reset button is shown only while the badge says MODIFIED). */
  onReset(): void;
  /** Builds and copies the Share_Link of the active Circuit. */
  onCopyLink(): void;
}

export interface BezelOptions {
  readonly registry: readonly Preset[];
  readonly callbacks: BezelCallbacks;
  readonly edit?: BezelEditCallbacks;
  /** False when no `AudioContext` constructor exists: the Mute_Toggle is disabled (Req 16.11). */
  readonly audioAvailable: boolean;
  /** False when the module Worker could not be constructed: the Fuzz_Button is disabled. */
  readonly fuzzSupported: boolean;
  readonly doc?: Document;
  readonly urlApi?: ObjectUrlApi;
}

export interface BezelRenderInput {
  readonly state: SessionState;
  /** True while Audio_Engine output is off (the initial state). */
  readonly muted: boolean;
}

export interface BezelPanel {
  readonly element: HTMLElement;
  /** Shows `url` in a selectable read-only field (clipboard unavailable or rejected). */
  showShareFallback(url: string): void;
  render(input: BezelRenderInput): void;
  destroy(): void;
}

interface ElementInit {
  readonly id: string;
  readonly className: string;
  readonly testId: string;
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  init: ElementInit,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  node.id = init.id;
  node.className = init.className;
  node.setAttribute('data-testid', init.testId);
  return node;
}

function group(doc: Document, modifier: string): HTMLDivElement {
  const node = doc.createElement('div');
  node.className = `rs-bezel__group rs-bezel__group--${modifier}`;
  return node;
}

function button(
  doc: Document,
  id: string,
  modifier: string,
  testId: string,
  label: string,
): HTMLButtonElement {
  const node = el(doc, 'button', {
    id,
    className: `rs-bezel__button rs-bezel__button--${modifier}`,
    testId,
  });
  node.type = 'button';
  node.textContent = label;
  return node;
}

/** Builds the Bezel_Bar. The caller appends `element` to the page and calls `render` on changes. */
export function createBezel(options: BezelOptions): BezelPanel {
  const { registry, callbacks, audioAvailable, fuzzSupported } = options;
  const doc = options.doc ?? document;
  const urlApi = options.urlApi ?? defaultObjectUrlApi;

  const root = el(doc, 'header', {
    id: BEZEL_IDS.root,
    className: 'rs-bezel',
    testId: 'bezel',
  });
  root.setAttribute('aria-label', 'Instrument bezel');

  // Preset_Selector (Requirement 2.1): registry order, labeled with `meta.title`.
  const presetGroup = group(doc, 'preset');
  const presetLabel = doc.createElement('label');
  presetLabel.className = 'rs-bezel__label';
  presetLabel.htmlFor = BEZEL_IDS.presetSelect;
  presetLabel.textContent = 'Preset';
  const presetSelect = el(doc, 'select', {
    id: BEZEL_IDS.presetSelect,
    className: 'rs-bezel__select',
    testId: 'preset-select',
  });
  for (const preset of registry) {
    const option = doc.createElement('option');
    option.value = preset.meta.id;
    option.textContent = preset.meta.title;
    presetSelect.appendChild(option);
  }
  const presetBadge = el(doc, 'span', {
    id: BEZEL_IDS.presetBadge,
    className: 'rs-bezel__preset-badge',
    testId: 'preset-badge',
  });
  const resetButton = button(
    doc, BEZEL_IDS.resetButton, 'reset', 'reset-button', RESET_LABEL,
  );
  resetButton.hidden = true;
  presetGroup.append(presetLabel, presetSelect, presetBadge, resetButton);

  const actionGroup = group(doc, 'actions');
  const verifyButton = button(
    doc, BEZEL_IDS.verifyButton, 'verify', 'verify-button', VERIFY_LABEL,
  );
  const fuzzButton = button(
    doc, BEZEL_IDS.fuzzButton, 'fuzz', 'fuzz-button', FUZZ_LABEL,
  );
  const fixToggle = button(
    doc, BEZEL_IDS.fixToggle, 'fix', 'fix-toggle', FIX_LABEL_FAULTY,
  );
  actionGroup.append(verifyButton, fuzzButton, fixToggle);

  const exportGroup = group(doc, 'export');
  const exportJson = button(
    doc, BEZEL_IDS.exportJson, 'export', 'export-json', EXPORT_JSON_LABEL,
  );
  const exportMarkdown = button(
    doc, BEZEL_IDS.exportMarkdown, 'export', 'export-markdown', EXPORT_MARKDOWN_LABEL,
  );
  exportGroup.append(exportJson, exportMarkdown);

  const statusGroup = group(doc, 'status');
  const muteToggle = button(
    doc, BEZEL_IDS.muteToggle, 'mute', 'mute-toggle', muteLabel(true),
  );
  muteToggle.setAttribute('aria-pressed', 'false');
  const digestBadge = el(doc, 'span', {
    id: BEZEL_IDS.digestBadge,
    className: 'rs-bezel__digest',
    testId: 'digest-badge',
  });
  digestBadge.setAttribute('role', 'note');
  const copyLink = button(
    doc, BEZEL_IDS.copyLink, 'copy-link', 'copy-link', COPY_LINK_LABEL,
  );
  const shareFallback = el(doc, 'input', {
    id: BEZEL_IDS.shareFallback,
    className: 'rs-bezel__share-fallback',
    testId: 'share-fallback',
  });
  shareFallback.readOnly = true;
  shareFallback.hidden = true;
  shareFallback.setAttribute('aria-label', 'Proof link');
  shareFallback.addEventListener('focus', () => shareFallback.select());
  statusGroup.append(copyLink, shareFallback, muteToggle, digestBadge);

  const hazardText = el(doc, 'p', {
    id: BEZEL_IDS.hazardText,
    className: 'rs-bezel__hazard',
    testId: 'hazard-text',
  });
  hazardText.setAttribute('aria-live', 'polite');
  hazardText.style.whiteSpace = 'pre-line';

  // Masthead: the title with the one-line plain-English subtitle under it. It shares the top row
  // with the status and export groups (that row had free width on the left), so the title adds
  // no bezel row at the Reference_Viewport.
  const masthead = doc.createElement('div');
  masthead.className = 'rs-bezel__masthead';
  const title = el(doc, 'h1', {
    id: BEZEL_IDS.title,
    className: 'rs-bezel__title',
    testId: 'app-title',
  });
  title.textContent = APP_TITLE;
  const tagline = el(doc, 'p', {
    id: BEZEL_IDS.tagline,
    className: 'rs-bezel__tagline',
    testId: 'app-tagline',
  });
  tagline.textContent = APP_TAGLINE;
  masthead.append(title, tagline);
  const topRow = doc.createElement('div');
  topRow.className = 'rs-bezel__top';
  topRow.append(masthead, statusGroup, exportGroup);

  // The hazard text is the first prose that says "rung" and "scan"; their meanings follow it inline
  // (same wrapper, so the gloss continues on the hazard's last line instead of adding a bezel row).
  const hazardGloss = el(doc, 'p', {
    id: BEZEL_IDS.hazardGloss,
    className: 'rs-bezel__gloss rs-gloss',
    testId: 'bezel-gloss',
  });
  hazardGloss.textContent = BEZEL_GLOSS_TEXT;
  const hazardRow = doc.createElement('div');
  hazardRow.className = 'rs-bezel__hazard-row';
  hazardRow.append(hazardText, hazardGloss);

  root.append(topRow, presetGroup, actionGroup, hazardRow);

  // Static availability (Requirements 14.9, 16.11).
  if (!audioAvailable) {
    muteToggle.disabled = true;
    muteToggle.title = AUDIO_UNAVAILABLE_TITLE;
  }
  if (!fuzzSupported) {
    fuzzButton.title = FUZZ_UNAVAILABLE_TITLE;
  }

  let latest: BezelRenderInput | undefined;

  function exportReceipt(format: 'json' | 'markdown'): void {
    if (latest === undefined) return;
    const { state } = latest;
    if (isExportDisabled(state, registry)) return;
    const preset = registry[state.presetIndex];
    if (preset === undefined) return;
    const result = state.results.get(activeResultKey(state, preset));
    if (result === undefined) return;

    const receipt = buildExportedReceipt(
      preset, state.variant, result, state.fuzzTelemetry, state.proofDelta,
    );
    const baseName = receiptFileBaseName(receipt);
    if (format === 'json') {
      downloadTextFile(
        doc, `${baseName}.json`, formatReceiptJson(receipt), 'application/json', urlApi,
      );
    } else {
      downloadTextFile(
        doc, `${baseName}.md`, formatReceiptMarkdown(receipt), 'text/markdown', urlApi,
      );
    }
  }

  const onPresetChange = (): void => callbacks.onSelectPreset(presetSelect.value);
  const onVerify = (): void => callbacks.onVerify();
  const onFuzz = (): void => callbacks.onFuzz();
  const onFix = (): void => callbacks.onToggleFix();
  const onMute = (): void => callbacks.onToggleMute();
  const onExportJson = (): void => exportReceipt('json');
  const onExportMarkdown = (): void => exportReceipt('markdown');
  const onReset = (): void => options.edit?.onReset();
  const onCopyLink = (): void => options.edit?.onCopyLink();

  presetSelect.addEventListener('change', onPresetChange);
  verifyButton.addEventListener('click', onVerify);
  fuzzButton.addEventListener('click', onFuzz);
  fixToggle.addEventListener('click', onFix);
  muteToggle.addEventListener('click', onMute);
  exportJson.addEventListener('click', onExportJson);
  exportMarkdown.addEventListener('click', onExportMarkdown);
  resetButton.addEventListener('click', onReset);
  copyLink.addEventListener('click', onCopyLink);

  function showShareFallback(url: string): void {
    shareFallback.value = url;
    shareFallback.hidden = false;
    shareFallback.focus();
    shareFallback.select();
  }

  function render(input: BezelRenderInput): void {
    latest = input;
    const { state, muted } = input;
    const preset = registry[state.presetIndex];
    if (preset === undefined) return;
    const variant = state.variant;

    if (presetSelect.value !== preset.meta.id) presetSelect.value = preset.meta.id;

    fixToggle.textContent = fixToggleLabel(variant);
    fixToggle.setAttribute('data-variant', variant);

    fuzzButton.disabled =
      !fuzzSupported || isFuzzButtonDisabled(state.fuzzTelemetry.status);

    const exportDisabled = isExportDisabled(state, registry);
    exportJson.disabled = exportDisabled;
    exportMarkdown.disabled = exportDisabled;

    muteToggle.textContent = muteLabel(muted);
    muteToggle.setAttribute('aria-pressed', muted ? 'false' : 'true');

    const modified = state.activeCircuit !== undefined;
    presetBadge.textContent = presetBadgeText(state, preset);
    presetBadge.setAttribute('data-modified', modified ? 'true' : 'false');
    resetButton.hidden = !modified;
    // A different Circuit makes the previously shown link stale.
    shareFallback.hidden = true;

    const badge = digestBadgeText(activeProgram(state, preset), variant);
    digestBadge.textContent = badge.text;
    digestBadge.title = badge.tooltip;
    digestBadge.setAttribute('aria-label', badge.accessibleName);
    digestBadge.setAttribute('data-variant', badge.variant);

    hazardText.textContent = bezelText(preset, variant);
    hazardText.setAttribute('data-variant', variant);
  }

  function destroy(): void {
    presetSelect.removeEventListener('change', onPresetChange);
    verifyButton.removeEventListener('click', onVerify);
    fuzzButton.removeEventListener('click', onFuzz);
    fixToggle.removeEventListener('click', onFix);
    muteToggle.removeEventListener('click', onMute);
    exportJson.removeEventListener('click', onExportJson);
    exportMarkdown.removeEventListener('click', onExportMarkdown);
    resetButton.removeEventListener('click', onReset);
    copyLink.removeEventListener('click', onCopyLink);
    root.remove();
    latest = undefined;
  }

  return { element: root, showShareFallback, render, destroy };
}
