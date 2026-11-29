/**
 * Preset_Registry: three industrial faulty-vs-fixed ladder circuits (Req 13).
 *
 * Each Preset pairs a faulty Program with a fixed Program that declares the same input tags,
 * plus one safety Invariant and descriptive metadata. The circuits use classic relay-ladder
 * idioms: start/stop seal-in rungs, guard and thermal interlocks, latched trips with reset
 * permissives, and TON start-warning delays.
 *
 * Every rung id that carries the fault exists in both versions with different content, so the
 * faulty Program's Blame_Report names a rung that differs between the two (Req 13.11).
 *
 * All values are deep-frozen plain data. Pure TypeScript: no DOM, no clocks, no randomness.
 *
 * Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.9, 13.11
 */

import type {
  ContactElement,
  OutputInstruction,
  Program,
  Rung,
  SeriesPath,
  TimerStatusBit,
} from '../plc/types';
import type { Invariant } from '../verifier/invariant';

export interface PresetMetadata {
  readonly id: string;
  readonly title: string;
  readonly hazard: string;
  readonly consequence: string;
  readonly fix: string;
}

export interface Preset {
  readonly meta: PresetMetadata;
  readonly faulty: Program;
  readonly fixed: Program;
  readonly invariant: Invariant;
}

// ---------------------------------------------------------------------------
// Ladder construction helpers
// ---------------------------------------------------------------------------

function xic(name: string): ContactElement {
  return { type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name } } };
}

function xio(name: string): ContactElement {
  return { type: 'contact', contact: { kind: 'XIO', ref: { sort: 'tag', name } } };
}

function xicTimer(name: string, status: TimerStatusBit): ContactElement {
  return { type: 'contact', contact: { kind: 'XIC', ref: { sort: 'timer', name, status } } };
}

/** Parallel branch; each argument is one series path. */
function branch(...paths: readonly (readonly ContactElement[])[]): ContactElement {
  const seriesPaths: SeriesPath[] = paths.map((elements) => ({ elements }));
  return { type: 'branch', branch: { paths: seriesPaths } };
}

function ote(target: string): OutputInstruction {
  return { op: 'OTE', target };
}

function otl(target: string): OutputInstruction {
  return { op: 'OTL', target };
}

function otu(target: string): OutputInstruction {
  return { op: 'OTU', target };
}

function ton(timer: string): OutputInstruction {
  return { op: 'TON', timer };
}

function rung(
  id: string,
  elements: readonly ContactElement[],
  outputs: readonly OutputInstruction[],
): Rung {
  return { id, network: { path: { elements } }, outputs };
}

function ref(name: string): Invariant {
  return { node: 'ref', ref: { sort: 'tag', name } };
}

function not(operand: Invariant): Invariant {
  return { node: 'not', operand };
}

function implies(left: Invariant, right: Invariant): Invariant {
  return { node: 'implies', left, right };
}

/** Recursively freezes plain data (objects and arrays). */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

// ---------------------------------------------------------------------------
// Preset 1: dual-coil-conveyor-hazard
// ---------------------------------------------------------------------------
//
// Belt conveyor with a start/stop seal-in, a safety-gate interlock, a jam photo-eye that
// latches a jam alarm after 3 scans of blockage, and a maintenance jog pushbutton.
//
// Fault: the jog pushbutton was added later as a second OTE on Conveyor_Motor at the bottom
// of the program. As the last writer in the scan it overrides the guarded run rung, so jog
// drives the belt with the safety gate open.
//
// Fix: jog becomes a request bit evaluated before the single motor rung, and the one and only
// Conveyor_Motor coil carries the guard and jam permissives for both run and jog.

const CONVEYOR_INPUTS = ['Start_PB', 'Stop_PB', 'Jog_PB', 'Guard_Closed', 'Jam_Eye'] as const;

const conveyorFaulty: Program = {
  inputs: CONVEYOR_INPUTS,
  bits: ['Run_Seal', 'Conveyor_Motor', 'Jam_Alarm'],
  timers: [{ name: 'Jam_TMR', preset: 3 }],
  rungs: [
    rung(
      'run_seal',
      [branch([xic('Start_PB')], [xic('Run_Seal')]), xio('Stop_PB'), xic('Guard_Closed'), xio('Jam_Alarm')],
      [ote('Run_Seal')],
    ),
    rung('motor_run', [xic('Run_Seal')], [ote('Conveyor_Motor')]),
    rung('jam_timer', [xic('Jam_Eye'), xic('Conveyor_Motor')], [ton('Jam_TMR')]),
    rung('jam_latch', [xicTimer('Jam_TMR', 'DN')], [otl('Jam_Alarm')]),
    rung('jam_reset', [xic('Stop_PB'), xio('Jam_Eye')], [otu('Jam_Alarm')]),
    // FAULT: second coil for Conveyor_Motor, no guard or jam permissive, last writer wins.
    rung('jog', [xic('Jog_PB')], [ote('Conveyor_Motor')]),
  ],
};

const conveyorFixed: Program = {
  inputs: CONVEYOR_INPUTS,
  bits: ['Run_Seal', 'Jog_Cmd', 'Conveyor_Motor', 'Jam_Alarm'],
  timers: [{ name: 'Jam_TMR', preset: 3 }],
  rungs: [
    rung(
      'run_seal',
      [branch([xic('Start_PB')], [xic('Run_Seal')]), xio('Stop_PB'), xic('Guard_Closed'), xio('Jam_Alarm')],
      [ote('Run_Seal')],
    ),
    // Jog only requests motion, and only while the belt is not already running.
    rung('jog', [xic('Jog_PB'), xio('Run_Seal')], [ote('Jog_Cmd')]),
    // Single coil for Conveyor_Motor; guard and jam permissives apply to run and jog alike.
    rung(
      'motor_run',
      [branch([xic('Run_Seal')], [xic('Jog_Cmd')]), xic('Guard_Closed'), xio('Jam_Alarm')],
      [ote('Conveyor_Motor')],
    ),
    rung('jam_timer', [xic('Jam_Eye'), xic('Conveyor_Motor')], [ton('Jam_TMR')]),
    rung('jam_latch', [xicTimer('Jam_TMR', 'DN')], [otl('Jam_Alarm')]),
    rung('jam_reset', [xic('Stop_PB'), xio('Jam_Eye')], [otu('Jam_Alarm')]),
  ],
};

/** The belt motor must be off whenever the safety gate is open. */
const conveyorInvariant: Invariant = implies(not(ref('Guard_Closed')), not(ref('Conveyor_Motor')));

// ---------------------------------------------------------------------------
// Preset 2: thermal-interlock-race
// ---------------------------------------------------------------------------
//
// Process heater with a start/stop seal-in and a latched thermal trip that needs a manual
// reset once the over-temperature switch clears.
//
// Fault: the heater output rung sits above the trip-latch rung, so in the scan where
// Over_Temp first closes the heater rung still reads last scan's Thermal_Trip = 0 and
// energizes the heater contactor alongside the over-temperature condition.
//
// Fix: the trip latch and reset rungs move above the heater rung, and the heater rung also
// carries the raw Over_Temp contact in series as a direct interlock.

const THERMAL_INPUTS = ['Start_PB', 'Stop_PB', 'Over_Temp', 'Trip_Reset'] as const;

const thermalFaulty: Program = {
  inputs: THERMAL_INPUTS,
  bits: ['Heat_Seal', 'Heater', 'Thermal_Trip'],
  timers: [],
  rungs: [
    rung(
      'heat_seal',
      [branch([xic('Start_PB')], [xic('Heat_Seal')]), xio('Stop_PB'), xio('Thermal_Trip')],
      [ote('Heat_Seal')],
    ),
    // FAULT: evaluated before trip_latch, so it reads a stale Thermal_Trip.
    rung('heater_out', [xic('Heat_Seal'), xio('Thermal_Trip')], [ote('Heater')]),
    rung('trip_latch', [xic('Over_Temp')], [otl('Thermal_Trip')]),
    rung('trip_reset', [xic('Trip_Reset'), xio('Over_Temp')], [otu('Thermal_Trip')]),
  ],
};

const thermalFixed: Program = {
  inputs: THERMAL_INPUTS,
  bits: ['Heat_Seal', 'Heater', 'Thermal_Trip'],
  timers: [],
  rungs: [
    rung('trip_latch', [xic('Over_Temp')], [otl('Thermal_Trip')]),
    rung('trip_reset', [xic('Trip_Reset'), xio('Over_Temp')], [otu('Thermal_Trip')]),
    rung(
      'heat_seal',
      [branch([xic('Start_PB')], [xic('Heat_Seal')]), xio('Stop_PB'), xio('Thermal_Trip')],
      [ote('Heat_Seal')],
    ),
    rung('heater_out', [xic('Heat_Seal'), xio('Thermal_Trip'), xio('Over_Temp')], [ote('Heater')]),
  ],
};

/** The heater must be off in any scan where the over-temperature switch is closed. */
const thermalInvariant: Invariant = implies(ref('Over_Temp'), not(ref('Heater')));

// ---------------------------------------------------------------------------
// Preset 3: estop-timer-trap
// ---------------------------------------------------------------------------
//
// Crusher motor with a latched start request, a 2-scan TON start-warning horn, and a motor
// seal-in. The E-stop was wired only into the start-delay timer rung on the assumption that
// dropping the timer drops the motor.
//
// Fault: once the motor runs, its seal-in branch parallels the timer DN contact, so the
// timer resetting on E-stop no longer matters and the motor keeps running with E-stop
// pressed. The start request is also never cleared by E-stop, so after the E-stop clears the
// horn and timer cycle again and the motor restarts without a new start command.
//
// Fix: E-stop is in series with the motor coil, E-stop unlatches the start request, and the
// request is consumed once the motor is running, so a restart needs a fresh Start_PB press.

const ESTOP_INPUTS = ['Start_PB', 'Stop_PB', 'E_Stop'] as const;

const estopFaulty: Program = {
  inputs: ESTOP_INPUTS,
  bits: ['Start_Req', 'Warn_Horn', 'Motor'],
  timers: [{ name: 'Start_TMR', preset: 2 }],
  rungs: [
    rung('start_req', [xic('Start_PB'), xio('E_Stop')], [otl('Start_Req')]),
    // FAULT: only Stop_PB clears the request; E-stop leaves it latched.
    rung('stop_req', [xic('Stop_PB')], [otu('Start_Req')]),
    rung('start_delay', [xic('Start_Req'), xio('E_Stop')], [ton('Start_TMR')]),
    rung('warn_horn', [xicTimer('Start_TMR', 'TT')], [ote('Warn_Horn')]),
    // FAULT: seal-in bypasses the E-stop, which lives only in the timer rung.
    rung(
      'motor_run',
      [branch([xicTimer('Start_TMR', 'DN')], [xic('Motor')]), xio('Stop_PB')],
      [ote('Motor')],
    ),
  ],
};

const estopFixed: Program = {
  inputs: ESTOP_INPUTS,
  bits: ['Start_Req', 'Warn_Horn', 'Motor'],
  timers: [{ name: 'Start_TMR', preset: 2 }],
  rungs: [
    rung('start_req', [xic('Start_PB'), xio('E_Stop'), xio('Motor')], [otl('Start_Req')]),
    rung('stop_req', [branch([xic('Stop_PB')], [xic('E_Stop')])], [otu('Start_Req')]),
    rung('start_delay', [xic('Start_Req'), xio('E_Stop')], [ton('Start_TMR')]),
    rung('warn_horn', [xicTimer('Start_TMR', 'TT')], [ote('Warn_Horn')]),
    rung(
      'motor_run',
      [branch([xicTimer('Start_TMR', 'DN')], [xic('Motor')]), xio('Stop_PB'), xio('E_Stop')],
      [ote('Motor')],
    ),
    // The start request is consumed once the motor is sealed in.
    rung('req_consumed', [xic('Motor')], [otu('Start_Req')]),
  ],
};

/** The motor must be off in any scan where the emergency stop is pressed. */
const estopInvariant: Invariant = implies(ref('E_Stop'), not(ref('Motor')));

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/** Exactly three Presets in fixed order (Req 13.1). Deep-frozen. */
export const PRESET_REGISTRY: readonly Preset[] = deepFreeze([
  {
    meta: {
      id: 'dual-coil-conveyor-hazard',
      title: 'Dual-Coil Conveyor Hazard',
      hazard:
        'A maintenance jog rung writes a second OTE to the conveyor motor coil at the bottom of the program. Being the last writer each scan, it overrides the guarded run rung.',
      consequence:
        'Pressing jog with the safety gate open starts the belt, exposing a technician reaching into the conveyor to nip points and entanglement.',
      fix:
        'Jog sets a request bit that feeds a single Conveyor_Motor coil, which carries the guard-closed and jam permissives for both run and jog.',
    },
    faulty: conveyorFaulty,
    fixed: conveyorFixed,
    invariant: conveyorInvariant,
  },
  {
    meta: {
      id: 'thermal-interlock-race',
      title: 'Thermal Interlock Race',
      hazard:
        'The heater output rung is scanned before the over-temperature trip latch, so it reads last scan\'s trip bit and stays energized during the scan in which the over-temperature switch closes.',
      consequence:
        'The heater contactor is energized while the vessel is already over temperature, risking element burnout, fluid boiling, or a fire before the next scan drops it out.',
      fix:
        'Move the trip latch and reset rungs above the heater rung and put the raw Over_Temp contact in series with the heater coil as a direct interlock.',
    },
    faulty: thermalFaulty,
    fixed: thermalFixed,
    invariant: thermalInvariant,
  },
  {
    meta: {
      id: 'estop-timer-trap',
      title: 'E-Stop Timer Trap',
      hazard:
        'The emergency stop is wired only into the TON start-delay rung. The motor seal-in parallels the timer done contact, and the latched start request survives an E-stop.',
      consequence:
        'The crusher motor keeps running with the E-stop pressed, and after the E-stop is released it restarts on its own after the warning horn, without anyone pressing start.',
      fix:
        'Put E_Stop in series with the motor coil, unlatch the start request on E-stop, and consume the request once the motor is sealed in so a restart needs a new start press.',
    },
    faulty: estopFaulty,
    fixed: estopFixed,
    invariant: estopInvariant,
  },
]);
