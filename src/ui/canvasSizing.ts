/**
 * Shared canvas backing-store sizing for the Ladder_Renderer and the CRT_Renderer
 * (Requirements 6.12, 9.1).
 *
 * Pure module: the caller reads `window.devicePixelRatio` and the element's CSS size and passes
 * them in, so this function never touches the DOM.
 */
export interface BackingSize {
  readonly widthPx: number;
  readonly heightPx: number;
}

/**
 * Backing-store size in whole device pixels: `Math.round(cssSize * dpr)` per axis.
 * Rounding avoids sub-pixel backing stores that blur strokes.
 */
export function backingStoreSize(cssWidth: number, cssHeight: number, dpr: number): BackingSize {
  return {
    widthPx: Math.round(cssWidth * dpr),
    heightPx: Math.round(cssHeight * dpr),
  };
}
