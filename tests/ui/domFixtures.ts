/**
 * Shared helpers for the jsdom panel tests (bezel, plant panel, diagnostic strip).
 * Sessions are built with the real `applySessionCommand` against the real Preset registry.
 */

import { PRESET_REGISTRY } from '../../src/presets/index';
import { evaluateInvariant } from '../../src/verifier/index';
import { applySessionCommand, createInitialSessionState } from '../../src/ui/session';
import type { SessionCommand, SessionState } from '../../src/ui/session';

export const REGISTRY = PRESET_REGISTRY;

/** Applies `commands` in order, starting from the initial session state. */
export function sessionAfter(...commands: readonly SessionCommand[]): SessionState {
  let state = createInitialSessionState(REGISTRY);
  for (const command of commands) {
    state = applySessionCommand(state, REGISTRY, command);
  }
  return state;
}

export function selectPreset(presetId: string): SessionCommand {
  return { type: 'SELECT_PRESET', presetId };
}

export const VERIFY: SessionCommand = { type: 'RUN_VERIFY' };
export const TOGGLE_FIX: SessionCommand = { type: 'TOGGLE_FIX' };

/** The first Selected_Cycle T (1-based) whose step violates the active preset's invariant. */
export function firstViolatingCycle(state: SessionState): number {
  const preset = REGISTRY[state.presetIndex];
  if (preset === undefined) throw new Error('preset index out of range');
  const index = state.activeTimeline.steps.findIndex(
    (step) => !evaluateInvariant(preset.invariant, step.state),
  );
  if (index < 0) throw new Error('timeline has no violating cycle');
  return index + 1;
}

/** Normalizes a CSS color the way the DOM does (jsdom turns hex into rgb()). */
export function normalizeColor(doc: Document, color: string): string {
  const probe = doc.createElement('span');
  probe.style.color = color;
  return probe.style.color;
}
