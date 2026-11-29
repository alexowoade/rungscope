/**
 * Near-worst-case Program for the BFS performance budget (Req 8.11).
 *
 * 8 inputs (256 Input_Vectors per expansion), 10 bit tags, 3 Timers, 20 Rungs mixing series
 * paths, parallel Branches, XIC/XIO, latches, and Timer status contacts. Its reachable state
 * space is far larger than 10,000, so default-bound BFS runs until `maxStates` caps it.
 * The Invariant always holds and reads an input tag, which forces the checker to evaluate it
 * on every successor (the slowest path).
 */

import type { ContactElement, Program, Rung, SeriesPath, TagRef } from '../../src/plc/types';
import type { Invariant } from '../../src/verifier/invariant';

const tag = (name: string): TagRef => ({ sort: 'tag', name });
const xic = (name: string): ContactElement => ({
  type: 'contact',
  contact: { kind: 'XIC', ref: tag(name) },
});
const xio = (name: string): ContactElement => ({
  type: 'contact',
  contact: { kind: 'XIO', ref: tag(name) },
});
const timerXic = (name: string, status: 'EN' | 'TT' | 'DN'): ContactElement => ({
  type: 'contact',
  contact: { kind: 'XIC', ref: { sort: 'timer', name, status } },
});
const timerXio = (name: string, status: 'EN' | 'TT' | 'DN'): ContactElement => ({
  type: 'contact',
  contact: { kind: 'XIO', ref: { sort: 'timer', name, status } },
});
const path = (...elements: ContactElement[]): SeriesPath => ({ elements });
const branch = (...paths: SeriesPath[]): ContactElement => ({ type: 'branch', branch: { paths } });
const coil = (
  id: string,
  op: 'OTE' | 'OTL' | 'OTU',
  target: string,
  ...elements: ContactElement[]
): Rung => ({ id, network: { path: path(...elements) }, outputs: [{ op, target }] });
const ton = (id: string, timer: string, ...elements: ContactElement[]): Rung => ({
  id,
  network: { path: path(...elements) },
  outputs: [{ op: 'TON', timer }],
});

export const PERF_PROGRAM: Program = {
  inputs: ['In0', 'In1', 'In2', 'In3', 'In4', 'In5', 'In6', 'In7'],
  bits: ['B0', 'B1', 'L0', 'L1', 'L2', 'L3', 'L4', 'L5', 'A0', 'A1'],
  timers: [
    { name: 'T0', preset: 5 },
    { name: 'T1', preset: 4 },
    { name: 'T2', preset: 5 },
  ],
  rungs: [
    coil('r00', 'OTE', 'B0', xic('In0'), xio('In1')),
    coil('r01', 'OTE', 'B1', branch(path(xic('In1')), path(xic('In2'), xio('B0')))),
    coil('r02', 'OTL', 'L3', xic('In2'), xic('In3')),
    coil('r03', 'OTU', 'L3', xio('In3'), branch(path(xic('In4')), path(xic('B1')))),
    coil('r04', 'OTL', 'L5', xic('In4'), xio('L0')),
    coil('r05', 'OTL', 'L4', xic('In5'), xio('In6')),
    coil('r06', 'OTU', 'L5', branch(path(xic('In6')), path(xic('In7')))),
    coil('r07', 'OTU', 'L4', xic('In7'), xic('L5')),
    coil('r08', 'OTL', 'L0', xic('In0'), xic('In4')),
    coil('r09', 'OTU', 'L0', xic('In1'), xic('In5')),
    coil('r10', 'OTL', 'L1', xic('In2'), xic('In6')),
    coil('r11', 'OTU', 'L1', xic('In3'), xic('In7')),
    coil('r12', 'OTL', 'L2', xic('B0'), xic('L0')),
    coil('r13', 'OTU', 'L2', xic('L4'), xio('L1')),
    ton('r14', 'T0', xic('In0'), branch(path(xic('In2')), path(xic('L0')))),
    ton('r15', 'T1', xic('In1'), xio('In7')),
    ton('r18', 'T2', xic('In3'), xio('In5')),
    coil('r16', 'OTE', 'A0', timerXic('T0', 'DN'), timerXic('T1', 'TT')),
    coil(
      'r17',
      'OTL',
      'A1',
      branch(path(xic('A0')), path(xic('L1'), timerXio('T1', 'DN'))),
    ),
    coil('r19', 'OTU', 'A1', xic('In5'), xic('In6')),
  ],
};

/** Always TRUE (B0 is an OTE of In0 AND NOT In1; DN implies EN), and it reads an input tag. */
export const PERF_INVARIANT: Invariant = {
  node: 'and',
  operands: [
    { node: 'implies', left: { node: 'ref', ref: tag('B0') }, right: { node: 'ref', ref: tag('In0') } },
    {
      node: 'implies',
      left: { node: 'ref', ref: { sort: 'timer', name: 'T0', status: 'DN' } },
      right: { node: 'ref', ref: { sort: 'timer', name: 'T0', status: 'EN' } },
    },
  ],
};
