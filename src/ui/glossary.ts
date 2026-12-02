/**
 * Plain-English copy for first-time visitors: the masthead title, the one-line tagline under it,
 * and the one-line meanings shown next to each PLC / verification term where it first appears.
 *
 * Pure constants: no DOM, no engine imports. Panels copy these strings into the DOM verbatim.
 *
 * Where each gloss is shown (first appearance on the page, top to bottom):
 *   rung, scan      Bezel_Bar, right under the preset hazard text (the first prose using both words)
 *   invariant       BFS panel, under the verdict line that prints the invariant expression
 *   Causal Blame    next to the "CAUSAL BLAME" label of the Blame_Readout
 *   counterexample  Proof_Delta_Banner, under the FAULTY / FIXED rows that print the word
 */

export const APP_TITLE = 'RungScope';

export const APP_TAGLINE =
  'A wrong wire in factory code can start a machine that should stay stopped.';

export const GLOSS = {
  rung: 'one step in the factory wiring diagram',
  causalBlame: 'the rung the checker blames for the fault',
  counterexample: 'the exact steps that break it',
  invariant: 'the safety rule',
  scan: 'one heartbeat of the machine',
} as const;

/** "Term: meaning." */
function gloss(term: string, meaning: string): string {
  return `${term}: ${meaning}.`;
}

/** Bezel line under the hazard text. */
export const BEZEL_GLOSS_TEXT = `${gloss('Rung', GLOSS.rung)} ${gloss('Scan', GLOSS.scan)}`;

/** BFS panel line under the verdict. */
export const INVARIANT_GLOSS_TEXT = gloss('Invariant', GLOSS.invariant);

/** Appended to the "CAUSAL BLAME" label (rendered without the label's uppercase transform). */
export const CAUSAL_BLAME_GLOSS_TEXT = `: ${GLOSS.causalBlame}`;

/** Proof_Delta_Banner line under the variant rows. */
export const COUNTEREXAMPLE_GLOSS_TEXT = gloss('Counterexample', GLOSS.counterexample);
