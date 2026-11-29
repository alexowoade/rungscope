/**
 * Single source of truth for the phosphor palette (Requirement 1.5).
 *
 * `src/style.css` declares the same literal hex values for DOM elements and references this file
 * in a comment; both Canvas renderers import `PALETTE` so the two canvases cannot drift apart.
 *
 * Pure module: no DOM access.
 */
export const PALETTE = {
  /** Bezel, darker shade. */
  bezelDark: '#14171a',
  /** Bezel, lighter shade. */
  bezelLight: '#1c2126',
  /** CRT glass background. */
  crtGlass: '#06110a',
  /** Phosphor trace and energized elements. */
  phosphor: '#39ff14',
  /** Dim graticule and de-energized elements. */
  dimPhosphor: '#1f8f3a',
  /** Warnings (for example BOUNDED_SAFE). */
  warning: '#ffb000',
  /** Faults and DANGER. */
  fault: '#ff3b30',
} as const;

export type PaletteColor = (typeof PALETTE)[keyof typeof PALETTE];
