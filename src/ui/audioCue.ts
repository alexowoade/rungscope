/**
 * Pure audio-cue selection for the instrument (Requirement 16).
 *
 * No DOM, no Web Audio, no clock, no randomness. The impure Audio_Engine
 * (`audioEngine.ts`) consumes the cue returned here.
 */

export type AudioCue = 'NONE' | 'RELAY_CLICK' | 'ALARM';

/**
 * Selects the Audio_Cue for a Selected_Cycle change.
 *
 * - `NONE` while muted or when the cycle is unchanged (Req 16.7).
 * - `ALARM` when the cycle changed to a Violating_Cycle (Req 16.6).
 * - `RELAY_CLICK` when the cycle changed to a non-violating cycle (Req 16.5).
 */
export function decideAudioCue(
  previousCycle: number,
  nextCycle: number,
  violatingAtNext: boolean,
  muted: boolean,
): AudioCue {
  if (muted || previousCycle === nextCycle) {
    return 'NONE';
  }
  return violatingAtNext ? 'ALARM' : 'RELAY_CLICK';
}

/** Mute_Toggle text: "Sound: OFF" when muted, "Sound: ON" otherwise (Req 16.2). */
export function muteLabel(muted: boolean): string {
  return muted ? 'Sound: OFF' : 'Sound: ON';
}
