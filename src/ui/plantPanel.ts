/**
 * Plant_Panel: the plain-English Plant Status Panel and its Hazard_Banner (impure DOM shell).
 *
 * All decisions come from pure helpers: `plantIndicatorStates`, `plantIndicatorText`,
 * `dangerTagsFor`, and `hazardBannerContent` in `plantMapping.ts`. This module only picks the
 * PLC_State of the Selected_Cycle and writes `textContent`, `className`, `data-*`, and `aria-*`.
 * State is always carried by text (the state word, and "DANGER: <word>" for danger indicators),
 * never by color alone (Req 5.9).
 *
 * The caller supplies the root element (for example `<section id="plant-panel">`). The panel
 * adds the class `rs-plant` to it and owns all of its children. The Instrument_UI design names no
 * element ids or classes for this panel, so the BEM-like names below are the contract with
 * `src/style.css`:
 *
 *   .rs-plant                          root (supplied by caller, class added here)
 *     .rs-plant__title                 <h2> "PLANT STATUS"
 *     .rs-plant__banner                Hazard_Banner <div role="status" aria-live="polite">
 *       --danger | --clear             modifier: Selected_Cycle violates / does not violate
 *       [data-hazard="danger|clear"]   same information as an attribute
 *       .rs-plant__banner-heading      "DANGER" or "NO HAZARD AT THIS CYCLE"; inline `color`
 *                                      is `#ff3b30` (danger) or phosphor green (clear)
 *       .rs-plant__banner-detail       Preset.meta.consequence while violating, else empty
 *     .rs-plant__mimic                 <div> holding the inline SVG Plant_Mimic; shown instead of
 *                                      the list while the active Circuit supports the diagram
 *     .rs-plant__list                  <ul aria-label="Plant indicators">
 *       .rs-plant__row                 <li>, one per Plant_Mapping entry, in mapping order
 *         --on | --off                 modifier: tag value 1 / 0
 *         --danger                     modifier: indicator is marked DANGER
 *         [data-tag] [data-value="0|1"] [data-danger="true|false"]
 *         .rs-plant__lamp              <span aria-hidden="true">, decorative colored lamp
 *         .rs-plant__name              plain-English equipment name
 *         .rs-plant__state             state word, e.g. "RUNNING" or "DANGER: RUNNING"
 *
 * Requirements: 5.1, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9
 */

import { createInitialState } from "../plc/index";
import type { PlcState, Program } from "../plc/index";
import type { Preset } from "../presets/index";
import type { Invariant } from "../verifier/index";
import {
  dangerTagsFor,
  hazardBannerContent,
  plantIndicatorStates,
  plantIndicatorText,
  plantMappingFor,
} from "./plantMapping";
import type { HazardBannerContent, PlantIndicatorState } from "./plantMapping";
import { mimicSupported, renderMimicSvg } from "./plantMimic";
import type { ActiveTimeline, Variant } from "./session";

/** Everything the panel needs to render one frame. */
export interface PlantPanelView {
  readonly preset: Preset;
  readonly variant: Variant;
  readonly timeline: ActiveTimeline;
  /** Selected_Cycle T, 0..N. Out-of-range values are clamped. */
  readonly selectedCycle: number;
  /** The displayed Program when it is not the Preset's own (live edit, IL, share link, FMEA). */
  readonly program?: Program;
  /** The displayed Invariant when it is not the Preset's own. */
  readonly invariant?: Invariant;
}

/** Plain data the DOM is written from; exported so it can be checked without a DOM. */
export interface PlantPanelModel {
  readonly banner: HazardBannerContent;
  readonly indicators: readonly PlantIndicatorViewModel[];
  /** Plant_Mimic markup; absent when the Circuit lacks the tags the diagram reads (Req 7.8). */
  readonly mimicSvg?: string;
}

export interface PlantIndicatorViewModel {
  readonly tag: string;
  readonly label: string;
  readonly value: 0 | 1;
  readonly danger: boolean;
  /** State word, prefixed with "DANGER: " while the indicator is marked danger. */
  readonly text: string;
}

export interface PlantPanelHandle {
  render(view: PlantPanelView): void;
}

/**
 * The PLC_State of the Selected_Cycle: the initial state at T=0, otherwise
 * `timeline.steps[T - 1].state` (Req 5.4). The cycle is clamped to 0..N.
 */
export function plcStateAtCycle(
  preset: Preset,
  variant: Variant,
  timeline: ActiveTimeline,
  selectedCycle: number,
  program?: Program,
): PlcState {
  const n = timeline.steps.length;
  const cycle = Math.min(Math.max(Math.trunc(selectedCycle) || 0, 0), n);
  const step = cycle === 0 ? undefined : timeline.steps[cycle - 1];
  if (step !== undefined) return step.state;
  return createInitialState(program ?? (variant === "FIXED" ? preset.fixed : preset.faulty));
}

/** Pure view-model for one frame (Req 5.1, 5.4, 5.5, 5.6, 5.7, 5.9). */
export function buildPlantPanelModel(view: PlantPanelView): PlantPanelModel {
  const state = plcStateAtCycle(
    view.preset,
    view.variant,
    view.timeline,
    view.selectedCycle,
    view.program,
  );
  const invariant = view.invariant ?? view.preset.invariant;
  const dangerTags = dangerTagsFor(invariant, state);
  const mapping = plantMappingFor(view.preset.meta.id);
  const indicators = plantIndicatorStates(mapping, state, dangerTags).map(
    (s: PlantIndicatorState): PlantIndicatorViewModel => ({
      tag: s.spec.tag,
      label: s.spec.label,
      value: s.value,
      danger: s.danger,
      text: plantIndicatorText(s),
    }),
  );
  const banner = hazardBannerContent(invariant, state, view.preset.meta.consequence);
  const program = view.program ?? (view.variant === "FIXED" ? view.preset.fixed : view.preset.faulty);
  if (!mimicSupported(program, view.preset.meta.id)) return { banner, indicators };
  const mimicSvg = renderMimicSvg({
    presetId: view.preset.meta.id,
    state,
    violating: banner.violating,
  });
  return mimicSvg === "" ? { banner, indicators } : { banner, indicators, mimicSvg };
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  node.className = className;
  return node;
}

function buildRow(doc: Document, item: PlantIndicatorViewModel): HTMLLIElement {
  const row = el(doc, "li", "rs-plant__row");
  row.classList.add(item.value === 1 ? "rs-plant__row--on" : "rs-plant__row--off");
  if (item.danger) row.classList.add("rs-plant__row--danger");
  row.dataset["tag"] = item.tag;
  row.dataset["value"] = String(item.value);
  row.dataset["danger"] = item.danger ? "true" : "false";

  const lamp = el(doc, "span", "rs-plant__lamp");
  lamp.setAttribute("aria-hidden", "true");
  const name = el(doc, "span", "rs-plant__name");
  name.textContent = item.label;
  const stateText = el(doc, "span", "rs-plant__state");
  stateText.textContent = item.text;

  row.append(lamp, name, stateText);
  return row;
}

/**
 * Builds the panel skeleton inside `root` and returns a handle whose `render` rewrites the
 * indicator rows and the Hazard_Banner for a given view. `render` is idempotent for equal views.
 */
export function mountPlantPanel(root: HTMLElement): PlantPanelHandle {
  const doc = root.ownerDocument;
  root.classList.add("rs-plant");

  const title = el(doc, "h2", "rs-plant__title");
  title.textContent = "PLANT STATUS";

  const banner = el(doc, "div", "rs-plant__banner");
  banner.setAttribute("role", "status");
  banner.setAttribute("aria-live", "polite");
  const heading = el(doc, "div", "rs-plant__banner-heading");
  const detail = el(doc, "div", "rs-plant__banner-detail");
  banner.append(heading, detail);

  const list = el(doc, "ul", "rs-plant__list");
  list.setAttribute("aria-label", "Plant indicators");

  const mimic = el(doc, "div", "rs-plant__mimic");
  mimic.hidden = true;

  root.replaceChildren(title, banner, mimic, list);

  return {
    render(view: PlantPanelView): void {
      const model = buildPlantPanelModel(view);

      const violating = model.banner.violating;
      banner.className = `rs-plant__banner rs-plant__banner--${violating ? "danger" : "clear"}`;
      banner.dataset["hazard"] = violating ? "danger" : "clear";
      heading.textContent = model.banner.heading;
      heading.style.color = model.banner.color;
      detail.textContent = model.banner.detail;

      list.replaceChildren(...model.indicators.map((item) => buildRow(doc, item)));

      // The SVG is generated by `renderMimicSvg` from literals and numbers only (never user text).
      mimic.hidden = model.mimicSvg === undefined;
      list.hidden = model.mimicSvg !== undefined;
      mimic.innerHTML = model.mimicSvg ?? "";
    },
  };
}
