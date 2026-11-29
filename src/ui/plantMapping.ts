/**
 * Plant_Mapping: per-Preset table from PLC tags to plain-English equipment names and state words,
 * plus the pure formatters behind the Plant_Panel and the Hazard_Banner.
 *
 * Pure module: no DOM access, no clocks, no randomness. Danger is never computed here by
 * re-deriving energization; it comes from `evaluateInvariant` on the engine's PlcState.
 *
 * Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9
 */

import type { Bit, PlcState } from "../plc/index";
import { evaluateInvariant, formatTagRef, invariantTagRefs } from "../verifier/index";
import type { Invariant } from "../verifier/index";
import { PALETTE } from "./palette";

export type PlantIndicatorKind = "input" | "bit";

export interface PlantIndicatorSpec {
  readonly tag: string;
  readonly label: string;
  readonly kind: PlantIndicatorKind;
  /** State word shown while the tag is 1. Defaults to ACTIVE (input) or ON (bit). */
  readonly onWord?: string;
  /** State word shown while the tag is 0. Defaults to INACTIVE (input) or OFF (bit). */
  readonly offWord?: string;
}

export type PlantMapping = readonly PlantIndicatorSpec[];

export interface PlantIndicatorState {
  readonly spec: PlantIndicatorSpec;
  readonly value: Bit;
  readonly danger: boolean;
}

export interface HazardBannerContent {
  readonly violating: boolean;
  /** "DANGER" or "NO HAZARD AT THIS CYCLE". */
  readonly heading: string;
  /** The Preset consequence text while violating, otherwise the empty string. */
  readonly detail: string;
  /** `PALETTE.fault` while violating, otherwise `PALETTE.phosphor`. */
  readonly color: string;
}

export const HAZARD_DANGER_TEXT = "DANGER";
export const HAZARD_CLEAR_TEXT = "NO HAZARD AT THIS CYCLE";

function indicator(
  tag: string,
  label: string,
  kind: PlantIndicatorKind,
  onWord: string,
  offWord: string,
): PlantIndicatorSpec {
  return Object.freeze({ tag, label, kind, onWord, offWord });
}

function mapping(...specs: PlantIndicatorSpec[]): PlantMapping {
  return Object.freeze(specs);
}

/** One entry per Preset id (Req 5.1, 5.2, 5.3). */
export const PLANT_MAPPINGS: Readonly<Record<string, PlantMapping>> = Object.freeze({
  "dual-coil-conveyor-hazard": mapping(
    indicator("Guard_Closed", "Safety Gate", "input", "CLOSED", "OPEN"),
    indicator("Conveyor_Motor", "Conveyor Motor", "bit", "RUNNING", "STOPPED"),
    indicator("Jog_PB", "Jog Button", "input", "PRESSED", "RELEASED"),
  ),
  "thermal-interlock-race": mapping(
    indicator("Over_Temp", "Over-Temp Sensor", "input", "OVER TEMP", "NORMAL"),
    indicator("Heater", "Heater", "bit", "ON", "OFF"),
    indicator("Flow_Valve", "Flow Valve", "bit", "OPEN", "CLOSED"),
  ),
  "estop-timer-trap": mapping(
    indicator("E_Stop", "E-Stop", "input", "PRESSED", "RELEASED"),
    indicator("Motor", "Crusher Motor", "bit", "RUNNING", "STOPPED"),
  ),
});

/** The mapping for a Preset id, or an empty mapping for an unknown id. */
export function plantMappingFor(presetId: string): PlantMapping {
  return Object.prototype.hasOwnProperty.call(PLANT_MAPPINGS, presetId)
    ? (PLANT_MAPPINGS[presetId] ?? [])
    : [];
}

/** Plain-English equipment name for a tag, or `undefined` when the mapping does not name it. */
export function plantLabelFor(tag: string, mapping: PlantMapping): string | undefined {
  for (const spec of mapping) {
    if (spec.tag === tag) return spec.label;
  }
  return undefined;
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function readIndicatorValue(spec: PlantIndicatorSpec, state: PlcState): Bit {
  const primary = spec.kind === "input" ? state.inputImage : state.bits;
  const secondary = spec.kind === "input" ? state.bits : state.inputImage;
  if (hasOwn(primary, spec.tag)) return primary[spec.tag] ?? 0;
  if (hasOwn(secondary, spec.tag)) return secondary[spec.tag] ?? 0;
  return 0;
}

/**
 * One state per mapping entry, in mapping order. `value` is read from the supplied PlcState (the
 * caller passes the initial state at T=0), and `danger` is true exactly when the tag is in
 * `dangerTags` (Req 5.1, 5.4, 5.6).
 */
export function plantIndicatorStates(
  mapping: PlantMapping,
  state: PlcState,
  dangerTags: ReadonlySet<string>,
): readonly PlantIndicatorState[] {
  return mapping.map((spec) => ({
    spec,
    value: readIndicatorValue(spec, state),
    danger: dangerTags.has(spec.tag),
  }));
}

/** The plain state word for an indicator value (Req 5.1, 5.9). */
export function plantStateWord(spec: PlantIndicatorSpec, value: Bit): string {
  if (value === 1) return spec.onWord ?? (spec.kind === "input" ? "ACTIVE" : "ON");
  return spec.offWord ?? (spec.kind === "input" ? "INACTIVE" : "OFF");
}

/**
 * State text shown beside the equipment name. A danger indicator always contains "DANGER", so the
 * state is conveyed without color (Req 5.6, 5.9).
 */
export function plantIndicatorText(state: PlantIndicatorState): string {
  const word = plantStateWord(state.spec, state.value);
  return state.danger ? `${HAZARD_DANGER_TEXT}: ${word}` : word;
}

/** True when the Invariant fails for this PLC_State (Req 5.8). */
export function isViolatingCycle(invariant: Invariant, state: PlcState): boolean {
  return !evaluateInvariant(invariant, state);
}

/**
 * Tags to mark as danger: every tag of the Invariant while the cycle violates it, otherwise none
 * (Req 5.6). Tags use `formatTagRef`, so timer refs read `Timer.STATUS`.
 */
export function dangerTagsFor(invariant: Invariant, state: PlcState): ReadonlySet<string> {
  if (!isViolatingCycle(invariant, state)) return new Set<string>();
  return new Set(invariantTagRefs(invariant).map(formatTagRef));
}

/**
 * Hazard_Banner content for a cycle (Req 5.5, 5.7, 5.8). `consequence` is the active Preset's
 * `meta.consequence`.
 */
export function hazardBannerContent(
  invariant: Invariant,
  state: PlcState,
  consequence: string,
): HazardBannerContent {
  if (isViolatingCycle(invariant, state)) {
    return {
      violating: true,
      heading: HAZARD_DANGER_TEXT,
      detail: consequence,
      color: PALETTE.fault,
    };
  }
  return { violating: false, heading: HAZARD_CLEAR_TEXT, detail: "", color: PALETTE.phosphor };
}
