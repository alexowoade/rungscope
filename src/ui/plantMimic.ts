/**
 * Plant_Mimic: a pure inline-SVG schematic of the physical plant for each Preset, redrawn from
 * the PLC_State of the Selected_Cycle. Elements that belong to the violated invariant carry the
 * class `rs-mimic__hot`, are stroked in the fault color, and flash through CSS while `violating`.
 *
 * Pure module: no DOM access, no clocks, no randomness. Identical `MimicView` values give an
 * identical markup string. Every interpolated value is a number or a literal in this file, so the
 * string is safe to assign to `innerHTML`.
 *
 * Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 7.8, 7.9
 */

import type { PlcState, Program } from '../plc/index';
import { PALETTE } from './palette';

export interface MimicView {
  readonly presetId: string;
  readonly state: PlcState;
  /** True while the Selected_Cycle violates the Invariant. */
  readonly violating: boolean;
}

/**
 * Tags (inputs, bits, or Timer names) each Preset's diagram reads. The names are the ones in
 * `PLANT_MAPPINGS` plus the timers the diagrams animate.
 */
export const MIMIC_REQUIRED_TAGS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'dual-coil-conveyor-hazard': ['Guard_Closed', 'Conveyor_Motor', 'Jog_PB', 'Jam_Alarm'],
  'thermal-interlock-race': ['Over_Temp', 'Heater', 'Flow_Valve', 'Preheat_TMR'],
  'estop-timer-trap': ['E_Stop', 'Motor', 'Warn_Horn', 'Start_TMR'],
});

/** True when `program` declares every tag the Preset's diagram reads (Req 7.8). */
export function mimicSupported(program: Program, presetId: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(MIMIC_REQUIRED_TAGS, presetId)) return false;
  const required = MIMIC_REQUIRED_TAGS[presetId] ?? [];
  return required.every(
    (tag) =>
      program.inputs.includes(tag) ||
      program.bits.includes(tag) ||
      program.timers.some((t) => t.name === tag),
  );
}

// ---------------------------------------------------------------------------
// State readers
// ---------------------------------------------------------------------------

function bit(state: PlcState, tag: string): boolean {
  const fromInput = state.inputImage[tag];
  if (fromInput !== undefined) return fromInput === 1;
  return state.bits[tag] === 1;
}

/** Timer accumulator as a 0..1 fraction of its preset (1 once done). */
function timerFraction(state: PlcState, name: string): number {
  const timer = state.timers[name];
  if (timer === undefined || timer.preset <= 0) return 0;
  return timer.DN === 1 ? 1 : Math.min(1, timer.acc / timer.preset);
}

// ---------------------------------------------------------------------------
// SVG helpers
// ---------------------------------------------------------------------------

const VIEW_W = 280;
const VIEW_H = 100;
/** Diagrams are drawn in a 240-unit design space and centered in the wider viewBox. */
const DESIGN_OFFSET_X = 20;
/** Label size in viewBox units; about 7px once the 100-unit height is scaled into the 80px panel. */
const LABEL_FONT = 9;

/** Rounds to one decimal so trig output prints the same everywhere. */
function n(value: number): string {
  return String(Math.round(value * 10) / 10);
}

interface Look {
  readonly color: string;
  readonly hot: boolean;
}

/** Green while `on`, dim when off, fault red (and flashing) when this element is violating. */
function look(on: boolean, violating: boolean, involved: boolean): Look {
  if (violating && involved) return { color: PALETTE.fault, hot: true };
  return { color: on ? PALETTE.phosphor : PALETTE.dimPhosphor, hot: false };
}

/** Attribute string shared by every stroked element. */
function stroke(l: Look, width = 2, fill = 'none'): string {
  return `fill="${fill}" stroke="${l.color}" stroke-width="${String(width)}" stroke-linecap="round" stroke-linejoin="round"${l.hot ? ' class="rs-mimic__hot"' : ''}`;
}

function text(x: number, y: number, color: string, content: string, anchor = 'middle'): string {
  return `<text x="${n(x)}" y="${n(y)}" fill="${color}" font-size="${String(LABEL_FONT)}" font-family="monospace" text-anchor="${anchor}">${content}</text>`;
}

/** Spoked wheel; the spokes turn with the scan counter while `spinning`. */
function wheel(cx: number, cy: number, r: number, spinning: boolean, scan: number, l: Look): string {
  const angle = spinning ? (scan * 40) % 360 : 0;
  const spokes = [0, 90]
    .map((deg) => {
      const a = ((deg + angle) * Math.PI) / 180;
      const dx = Math.cos(a) * r;
      const dy = Math.sin(a) * r;
      return `<line x1="${n(cx - dx)}" y1="${n(cy - dy)}" x2="${n(cx + dx)}" y2="${n(cy + dy)}" ${stroke(l, 1)}/>`;
    })
    .join('');
  return `<circle cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}" ${stroke(l, 1.5)}/>${spokes}`;
}

// ---------------------------------------------------------------------------
// Diagrams
// ---------------------------------------------------------------------------

/** Conveyor rollers under a belt, a hinged guard gate, jog button, and jam lamp. */
function conveyor(view: MimicView): string {
  const { state, violating } = view;
  const motor = bit(state, 'Conveyor_Motor');
  const guardClosed = bit(state, 'Guard_Closed');
  const belt = look(motor, violating, true);
  const gate = look(guardClosed, violating, true);
  const calm = look(false, false, false);
  const jog = look(bit(state, 'Jog_PB'), false, false);
  const jam = bit(state, 'Jam_Alarm') ? { color: PALETTE.warning, hot: false } : look(false, false, false);

  const rollers = [34, 64, 94, 124, 154]
    .map((cx) => wheel(cx, 66, 8, motor, state.scan, belt))
    .join('');
  // Hinge at (186, 22): closed hangs straight down; open swings out to the right, clear of the lamps.
  const swing = guardClosed ? 0 : 60;
  const a = (swing * Math.PI) / 180;
  const gateX = n(186 + Math.sin(a) * 34);
  const gateY = n(22 + Math.cos(a) * 34);

  return [
    `<line x1="20" y1="76" x2="168" y2="76" ${stroke(belt)}/>`,
    `<line x1="20" y1="56" x2="168" y2="56" ${stroke(belt)}/>`,
    rollers,
    `<line x1="186" y1="22" x2="${gateX}" y2="${gateY}" ${stroke(gate, 3)}/>`,
    `<circle cx="186" cy="22" r="3" ${stroke(gate, 1.5, gate.hot ? PALETTE.fault : 'none')}/>`,
    `<circle cx="200" cy="66" r="6" ${stroke(jog, 2, bit(state, 'Jog_PB') ? PALETTE.phosphor : 'none')}/>`,
    `<circle cx="200" cy="86" r="4" ${stroke(jam, 2, jam.color === PALETTE.warning ? PALETTE.warning : 'none')}/>`,
    text(100, 94, belt.color, motor ? 'BELT RUNNING' : 'BELT STOPPED'),
    text(186, 10, gate.color, guardClosed ? 'GATE CLOSED' : 'GATE OPEN'),
    text(212, 69, calm.color, 'JOG', 'start'),
    text(212, 89, calm.color, 'JAM', 'start'),
  ].join('');
}

/** Thermal vessel with purge valve, preheat level bar, heater coils, and over-temp gauge. */
function thermal(view: MimicView): string {
  const { state, violating } = view;
  const heater = bit(state, 'Heater');
  const valveOpen = bit(state, 'Flow_Valve');
  const overTemp = bit(state, 'Over_Temp');
  const level = timerFraction(state, 'Preheat_TMR');

  const vessel = look(true, violating, true);
  const coils = look(heater, violating, true);
  const valve = look(valveOpen, false, false);
  const gauge = look(overTemp, violating, true);
  const bar = look(level > 0, false, false);

  const barTop = 80 - level * 56;
  const coilPath = 'M82 76 l8 -8 l8 8 l8 -8 l8 8 l8 -8 l8 8 l8 -8';
  const fill = level > 0 ? `<rect x="14" y="${n(barTop)}" width="12" height="${n(80 - barTop)}" fill="${bar.color}" opacity="0.6"/>` : '';

  return [
    // Inlet pipe and purge valve (bow-tie).
    `<line x1="120" y1="6" x2="120" y2="18" ${stroke(valve)}/>`,
    `<path d="M108 18 L132 34 L132 18 L108 34 Z" ${stroke(valve, 2, valveOpen ? PALETTE.phosphor : 'none')}/>`,
    `<line x1="120" y1="34" x2="120" y2="40" ${stroke(valve)}/>`,
    // Vessel.
    `<path d="M72 40 L72 84 Q72 90 78 90 L162 90 Q168 90 168 84 L168 40 Z" ${stroke(vessel)}/>`,
    `<path d="${coilPath}" ${stroke(coils, 2.5)}/>`,
    // Preheat level indicator.
    `<rect x="14" y="24" width="12" height="56" ${stroke(bar, 1.5)}/>`,
    fill,
    // Over-temperature thermometer.
    `<circle cx="206" cy="78" r="7" ${stroke(gauge, 2, overTemp ? gauge.color : 'none')}/>`,
    `<rect x="203" y="24" width="6" height="48" ${stroke(gauge, 1.5)}/>`,
    text(20, 94, bar.color, 'PREHEAT', 'middle'),
    text(150, 20, valve.color, valveOpen ? 'PURGE OPEN' : 'PURGE SHUT', 'start'),
    text(120, 62, coils.color, heater ? 'HEATER ON' : 'HEATER OFF'),
    text(206, 94, gauge.color, overTemp ? 'OVER TEMP' : 'TEMP OK'),
  ].join('');
}

/** Motor shaft with mushroom E-Stop and a start-timer dial. */
function motorDiagram(view: MimicView): string {
  const { state, violating } = view;
  const running = bit(state, 'Motor');
  const estop = bit(state, 'E_Stop');
  const horn = bit(state, 'Warn_Horn');
  const fraction = timerFraction(state, 'Start_TMR');

  const body = look(running, violating, true);
  const stop = look(estop, violating, true);
  const dial = look(fraction > 0, false, false);
  const alarm = horn ? { color: PALETTE.warning, hot: false } : look(false, false, false);

  const dropped = estop ? 4 : 0;
  const hand = (fraction * 2 * Math.PI) - Math.PI / 2;
  const handX = 200 + Math.cos(hand) * 14;
  const handY = 46 + Math.sin(hand) * 14;

  return [
    // Motor body and shaft.
    `<rect x="20" y="20" width="70" height="34" rx="4" ${stroke(body)}/>`,
    `<line x1="90" y1="37" x2="128" y2="37" ${stroke(body, 3)}/>`,
    wheel(140, 37, 12, running, state.scan, body),
    // Mushroom E-Stop.
    `<rect x="62" y="${String(76 + dropped)}" width="28" height="6" ${stroke(stop, 2)}/>`,
    `<path d="M58 ${String(76 + dropped)} Q76 ${String(58 + dropped)} 94 ${String(76 + dropped)} Z" ${stroke(stop, 2, estop ? stop.color : 'none')}/>`,
    // Start-timer dial.
    `<circle cx="200" cy="46" r="18" ${stroke(dial, 2)}/>`,
    `<line x1="200" y1="46" x2="${n(handX)}" y2="${n(handY)}" ${stroke(dial, 2)}/>`,
    `<circle cx="200" cy="82" r="4" ${stroke(alarm, 2, horn ? PALETTE.warning : 'none')}/>`,
    text(55, 14, body.color, running ? 'MOTOR RUNNING' : 'MOTOR STOPPED'),
    text(100, 88, stop.color, estop ? 'E-STOP PRESSED' : 'E-STOP READY', 'start'),
    text(200, 20, dial.color, 'START TIMER'),
    text(200, 96, alarm.color, 'HORN'),
  ].join('');
}

/** Pure SVG markup for one view (Req 7.5-7.7, 7.9). Empty string for an unknown Preset id. */
export function renderMimicSvg(view: MimicView): string {
  let body: string;
  let label: string;
  switch (view.presetId) {
    case 'dual-coil-conveyor-hazard':
      body = conveyor(view);
      label = 'Conveyor with hinged guard gate';
      break;
    case 'thermal-interlock-race':
      body = thermal(view);
      label = 'Thermal vessel with purge valve, preheat level, and heater coils';
      break;
    case 'estop-timer-trap':
      body = motorDiagram(view);
      label = 'Motor shaft with mushroom E-Stop and start timer dial';
      break;
    default:
      return '';
  }
  const status = view.violating ? 'hazard: invariant violated' : 'no hazard';
  return `<svg class="rs-mimic" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(VIEW_W)} ${String(VIEW_H)}" role="img" aria-label="${label}, ${status}"><g transform="translate(${String(DESIGN_OFFSET_X)} 0)">${body}</g></svg>`;
}
