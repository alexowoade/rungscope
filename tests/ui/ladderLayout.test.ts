import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type {
  Branch,
  Contact,
  OutputInstruction,
  Program,
  SeriesPath,
  TagRef,
} from '../../src/plc/index';
import type { InputVector, RungTraceEntry } from '../../src/plc/index';
import { createInitialState, stepScanCycle } from '../../src/plc/index';
import { PRESET_REGISTRY } from '../../src/presets/index';
import { formatTagRef, replayTrace } from '../../src/verifier/index';
import { describeContact, describeOutput } from '../../src/ui/plainEnglish';
import {
  plantMappingFor,
  type PlantIndicatorSpec,
  type PlantMapping,
} from '../../src/ui/plantMapping';
import {
  BOX_TEXT_PAD,
  LADDER_FONTS,
  LADDER_METRICS,
  RUNG_LABEL_PAD,
  computeLadderLayout,
  contactSubLabel,
  estimateTextWidth,
  fitSubLabel,
  mnemonicFor,
  outputSubLabel,
  outputTitle,
  timerBoxText,
  titleFontPx,
  wrapText,
  type LadderLayout,
  type RungGeometry,
  type SymbolBox,
} from '../../src/ui/ladderLayout';
import { inputSequenceArbitrary, validProgramArbitrary } from '../arbitraries';

// ---------------------------------------------------------------------------
// Shared helpers (tasks 17.2-17.7 append their properties below)
// ---------------------------------------------------------------------------

/** Fixed seed so any failure reproduces identically. */
const SEED = 29;
const NUM_RUNS = 100;

/** Valid Programs: 1-8 Rungs with series paths, nested Branches, and 1-3 outputs per Rung. */
const programArb = validProgramArbitrary();

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw new Error(`missing ${what}`);
  }
  return value;
}

function right(box: SymbolBox): number {
  return box.x + box.width;
}

function bottom(box: SymbolBox): number {
  return box.y + box.height;
}

interface RungBoxes {
  readonly contacts: ReadonlyMap<number, SymbolBox>;
  readonly outputs: ReadonlyMap<number, SymbolBox>;
}

function indexBoxes(rung: RungGeometry): RungBoxes {
  const contacts = new Map<number, SymbolBox>();
  const outputs = new Map<number, SymbolBox>();
  for (const box of rung.symbolBoxes) {
    if (box.kind === 'contact') {
      contacts.set(need(box.contactIndex, 'contactIndex'), box);
    } else {
      outputs.set(need(box.outputIndex, 'outputIndex'), box);
    }
  }
  return { contacts, outputs };
}

// ---------------------------------------------------------------------------
// Property 29: Ladder layout ordering
// ---------------------------------------------------------------------------

/**
 * Walks a series path of the Program (not the layout) in depth-first order, looking up each
 * Contact's box by its depth-first index, and asserts the Req 6.2 ordering:
 *   - every box of a later series element lies right of every box of earlier elements, and
 *   - the paths of a Branch occupy disjoint, top-to-bottom ordered bands in path order.
 * Returns every box found under `path`.
 */
function checkSeriesOrder(
  path: SeriesPath,
  contacts: ReadonlyMap<number, SymbolBox>,
  counter: { n: number },
): SymbolBox[] {
  const seen: SymbolBox[] = [];
  for (const element of path.elements) {
    let group: SymbolBox[];
    if (element.type === 'contact') {
      group = [need(contacts.get(counter.n), `contact box ${counter.n}`)];
      counter.n += 1;
    } else {
      group = checkBranchOrder(element.branch, contacts, counter);
    }
    if (seen.length > 0 && group.length > 0) {
      const seenRight = Math.max(...seen.map(right));
      const groupLeft = Math.min(...group.map((b) => b.x));
      expect(seenRight).toBeLessThanOrEqual(groupLeft);
    }
    seen.push(...group);
  }
  return seen;
}

function checkBranchOrder(
  branch: Branch,
  contacts: ReadonlyMap<number, SymbolBox>,
  counter: { n: number },
): SymbolBox[] {
  const seen: SymbolBox[] = [];
  for (const path of branch.paths) {
    const group = checkSeriesOrder(path, contacts, counter);
    if (seen.length > 0 && group.length > 0) {
      // Stacked: later paths sit strictly below earlier ones, so their y-offsets are distinct.
      const seenBottom = Math.max(...seen.map(bottom));
      const groupTop = Math.min(...group.map((b) => b.y));
      expect(seenBottom).toBeLessThanOrEqual(groupTop);
    }
    seen.push(...group);
  }
  return seen;
}

function checkLayoutOrdering(program: Program, layout: LadderLayout): void {
  // Req 6.1: rungs top to bottom in Program order between the rails.
  expect(layout.rungs).toHaveLength(program.rungs.length);
  expect(layout.leftRailX).toBeLessThan(layout.rightRailX);

  layout.rungs.forEach((geometry, i) => {
    const rung = need(program.rungs[i], `program rung ${i}`);
    expect(geometry.index).toBe(i);
    expect(geometry.id).toBe(rung.id);

    const next = layout.rungs[i + 1];
    if (next !== undefined) {
      expect(geometry.y).toBeLessThan(next.y);
      expect(geometry.y + geometry.height).toBeLessThanOrEqual(next.y);
    }

    for (const box of geometry.symbolBoxes) {
      expect(box.rungIndex).toBe(i);
      expect(box.x).toBeGreaterThanOrEqual(layout.leftRailX);
      expect(right(box)).toBeLessThanOrEqual(layout.rightRailX);
      expect(box.y).toBeGreaterThanOrEqual(geometry.y);
      expect(bottom(box)).toBeLessThanOrEqual(geometry.y + geometry.height);
    }

    const { contacts, outputs } = indexBoxes(geometry);

    // Req 6.2: contacts left to right in series order, Branch paths stacked.
    const counter = { n: 0 };
    const contactBoxes = checkSeriesOrder(rung.network.path, contacts, counter);
    expect(contacts.size).toBe(counter.n);
    expect(contactBoxes).toHaveLength(counter.n);

    // Req 6.3: outputs right of every contact, stacked in listed order.
    expect(outputs.size).toBe(rung.outputs.length);
    const rightmostContact =
      contactBoxes.length === 0 ? layout.leftRailX : Math.max(...contactBoxes.map(right));
    let previous: SymbolBox | undefined;
    rung.outputs.forEach((_, outputIndex) => {
      const box = need(outputs.get(outputIndex), `output box ${outputIndex}`);
      expect(box.x).toBeGreaterThanOrEqual(rightmostContact);
      if (previous !== undefined) {
        expect(bottom(previous)).toBeLessThanOrEqual(box.y);
      }
      previous = box;
    });
  });
}

describe('computeLadderLayout ordering', () => {
  // Feature: instrument-ui, Property 29: Ladder layout ordering
  it('Property 29: rungs, series contacts, branch paths, and outputs are ordered per the Program', () => {
    // **Validates: Requirements 6.1, 6.2, 6.3**
    fc.assert(
      fc.property(programArb, (program) => {
        checkLayoutOrdering(program, computeLadderLayout(program));
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('orders a hand-built rung with a two-path Branch and two outputs', () => {
    const program: Program = {
      inputs: ['A', 'B', 'C'],
      bits: ['X', 'Y'],
      timers: [],
      rungs: [
        {
          id: 'R0',
          network: {
            path: {
              elements: [
                { type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'A' } } },
                {
                  type: 'branch',
                  branch: {
                    paths: [
                      {
                        elements: [
                          { type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'B' } } },
                        ],
                      },
                      {
                        elements: [
                          { type: 'contact', contact: { kind: 'XIO', ref: { sort: 'tag', name: 'C' } } },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          },
          outputs: [
            { op: 'OTE', target: 'X' },
            { op: 'OTL', target: 'Y' },
          ],
        },
        {
          id: 'R1',
          network: { path: { elements: [] } },
          outputs: [{ op: 'OTU', target: 'Y' }],
        },
      ],
    };
    const layout = computeLadderLayout(program);
    checkLayoutOrdering(program, layout);

    const boxes = need(layout.rungs[0], 'rung 0').symbolBoxes;
    const a = need(boxes.find((b) => b.kind === 'contact' && b.contactIndex === 0), 'A');
    const b = need(boxes.find((x) => x.kind === 'contact' && x.contactIndex === 1), 'B');
    const c = need(boxes.find((x) => x.kind === 'contact' && x.contactIndex === 2), 'C');
    expect(a.x).toBeLessThan(b.x);
    expect(b.x).toBe(c.x);
    expect(b.y).toBeLessThan(c.y);
  });
});

// ---------------------------------------------------------------------------
// Property 30: Mnemonic and TON ACC/PRE text correctness
// ---------------------------------------------------------------------------

const nameArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,11}$/);

const tagRefArb: fc.Arbitrary<TagRef> = fc.oneof(
  nameArb.map((name): TagRef => ({ sort: 'tag', name })),
  fc.record({
    sort: fc.constant('timer' as const),
    name: nameArb,
    status: fc.constantFrom('EN' as const, 'TT' as const, 'DN' as const),
  }),
);

const contactArb: fc.Arbitrary<Contact> = fc.record({
  kind: fc.constantFrom('XIC' as const, 'XIO' as const),
  ref: tagRefArb,
});

const coilArb: fc.Arbitrary<OutputInstruction> = fc.record({
  op: fc.constantFrom('OTE' as const, 'OTL' as const, 'OTU' as const),
  target: nameArb,
});

const tonArb: fc.Arbitrary<OutputInstruction> = nameArb.map((timer) => ({
  op: 'TON' as const,
  timer,
}));

const EXPECTED_MNEMONIC: Readonly<Record<string, string>> = {
  XIC: '][',
  XIO: ']/[',
  OTE: '( )',
  OTL: '(L)',
  OTU: '(U)',
};

function expectedMnemonic(instr: Contact | OutputInstruction): string | undefined {
  const key = 'kind' in instr ? instr.kind : instr.op;
  return EXPECTED_MNEMONIC[key];
}

describe('mnemonicFor and timerBoxText', () => {
  // Feature: instrument-ui, Property 30: Mnemonic and TON ACC/PRE text correctness
  it('Property 30: mnemonicFor returns the classic relay symbol for every contact and coil', () => {
    // **Validates: Requirements 6.4**
    fc.assert(
      fc.property(fc.oneof(contactArb, coilArb), (instr) => {
        expect(mnemonicFor(instr)).toBe(need(expectedMnemonic(instr), 'expected mnemonic'));
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('Property 30: mnemonicFor labels every TON as a distinct, non-symbol box label', () => {
    // **Validates: Requirements 6.4**
    fc.assert(
      fc.property(tonArb, (instr) => {
        const label = mnemonicFor(instr);
        expect(label).toBe('TON');
        expect(Object.values(EXPECTED_MNEMONIC)).not.toContain(label);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('Property 30: every symbol box in a computed layout carries the mnemonic of its instruction', () => {
    // **Validates: Requirements 6.4**
    fc.assert(
      fc.property(programArb, (program) => {
        const layout = computeLadderLayout(program);
        layout.rungs.forEach((geometry, i) => {
          const rung = need(program.rungs[i], `program rung ${i}`);
          const { outputs } = indexBoxes(geometry);
          rung.outputs.forEach((output, outputIndex) => {
            const box = need(outputs.get(outputIndex), `output box ${outputIndex}`);
            expect(box.mnemonic).toBe(mnemonicFor(output));
          });
          for (const box of geometry.symbolBoxes) {
            if (box.kind === 'contact') {
              expect(['][', ']/[']).toContain(box.mnemonic);
            }
          }
        });
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('Property 30: TON box text names the timer and shows ACC and PRE followed by acc and preset', () => {
    // **Validates: Requirements 6.5, 7.7**
    fc.assert(
      fc.property(
        nameArb,
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        (timerName, acc, preset) => {
          const text = timerBoxText(timerName, acc, preset);
          expect(text.name).toBe(timerName);
          expect(text.counts).toContain('ACC');
          expect(text.counts).toContain('PRE');
          const match = /^ACC (\d+) PRE (\d+)$/.exec(text.counts);
          expect(match).not.toBeNull();
          expect(Number(match?.[1])).toBe(acc);
          expect(Number(match?.[2])).toBe(preset);
          expect(text.counts.indexOf('ACC')).toBeLessThan(text.counts.indexOf('PRE'));
          // Pure: identical inputs give identical text.
          expect(timerBoxText(timerName, acc, preset)).toEqual(text);
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('draws the documented symbols and TON text for hand-built instructions', () => {
    const ref: TagRef = { sort: 'tag', name: 'Start' };
    expect(mnemonicFor({ kind: 'XIC', ref })).toBe('][');
    expect(mnemonicFor({ kind: 'XIO', ref })).toBe(']/[');
    expect(mnemonicFor({ op: 'OTE', target: 'M' })).toBe('( )');
    expect(mnemonicFor({ op: 'OTL', target: 'M' })).toBe('(L)');
    expect(mnemonicFor({ op: 'OTU', target: 'M' })).toBe('(U)');
    expect(mnemonicFor({ op: 'TON', timer: 'T1' })).toBe('TON');
    expect(timerBoxText('T1', 3, 5)).toEqual({ name: 'T1', counts: 'ACC 3 PRE 5' });
  });
});

// ---------------------------------------------------------------------------
// Property 31: Every symbol and rung header carries required labels
// ---------------------------------------------------------------------------

/** Contacts of a series path in the engine's depth-first, left-to-right order. */
function flattenContacts(path: SeriesPath, into: Contact[] = []): Contact[] {
  for (const element of path.elements) {
    if (element.type === 'contact') {
      into.push(element.contact);
    } else {
      for (const p of element.branch.paths) {
        flattenContacts(p, into);
      }
    }
  }
  return into;
}

/** The tag name Req 6.6 requires under the mnemonic, derived from the Program (not the layout). */
function expectedTagLabel(instr: Contact | OutputInstruction): string {
  if ('kind' in instr) {
    return formatTagRef(instr.ref);
  }
  return instr.op === 'TON' ? instr.timer : instr.target;
}

/**
 * The label the Ladder_Renderer draws for a symbol box: mnemonic, tag name, and the compact
 * Plain_English_Description sub-label (Req 6.6). The layout carries mnemonic and tag name; the
 * description comes from the Plain_English_Describer.
 */
function symbolLabel(
  box: SymbolBox,
  program: Program,
  instr: Contact | OutputInstruction,
  mapping: PlantMapping,
): string {
  const description =
    'kind' in instr
      ? describeContact(instr, mapping)
      : describeOutput(
          instr,
          instr.op === 'TON' ? program.timers.find((t) => t.name === instr.timer) : undefined,
          mapping,
        );
  return [box.mnemonic, box.tagLabel, description].join('\n');
}

/** Rung header (Req 6.7): the Rung index and the Rung id. */
function rungHeaderText(geometry: RungGeometry): string {
  return `${geometry.index} ${geometry.id}`;
}

/** A mapping that gives every declared tag and timer a distinct plain-English label. */
function fullMapping(program: Program): PlantMapping {
  return [...program.inputs, ...program.bits, ...program.timers.map((t) => t.name)].map(
    (tag, i): PlantIndicatorSpec => ({
      tag,
      label: `Equipment ${i}`,
      kind: i % 2 === 0 ? 'input' : 'bit',
    }),
  );
}

function checkRequiredLabels(program: Program, layout: LadderLayout, mapping: PlantMapping): void {
  layout.rungs.forEach((geometry, i) => {
    const rung = need(program.rungs[i], `program rung ${i}`);

    // Req 6.7: header text contains the Rung index and the Rung id.
    const header = rungHeaderText(geometry);
    expect(geometry.index).toBe(i);
    expect(geometry.id).toBe(rung.id);
    expect(header).toContain(String(geometry.index));
    expect(header).toContain(rung.id);

    const contacts = flattenContacts(rung.network.path);
    const { contacts: contactBoxes, outputs: outputBoxes } = indexBoxes(geometry);

    // Req 6.6: every box (contact and output) carries mnemonic, tag name, and a description.
    expect(geometry.symbolBoxes).toHaveLength(contacts.length + rung.outputs.length);
    const checkBox = (box: SymbolBox, instr: Contact | OutputInstruction): void => {
      const label = symbolLabel(box, program, instr, mapping);
      expect(box.mnemonic.length).toBeGreaterThan(0);
      expect(box.mnemonic).toBe(mnemonicFor(instr));
      expect(box.tagLabel.length).toBeGreaterThan(0);
      expect(box.tagLabel).toBe(expectedTagLabel(instr));
      expect(label).toContain(box.mnemonic);
      expect(label).toContain(box.tagLabel);
      const description = label.split('\n').slice(2).join('\n');
      expect(description.trim().length).toBeGreaterThan(0);
    };
    contacts.forEach((contact, contactIndex) => {
      checkBox(need(contactBoxes.get(contactIndex), `contact box ${contactIndex}`), contact);
    });
    rung.outputs.forEach((output, outputIndex) => {
      checkBox(need(outputBoxes.get(outputIndex), `output box ${outputIndex}`), output);
    });
  });
}

describe('computeLadderLayout labels', () => {
  // Feature: instrument-ui, Property 31: Every symbol and rung header carries required labels
  it('Property 31: every symbol box has mnemonic, tag name, and a description; every rung header has index and id', () => {
    // **Validates: Requirements 6.6, 6.7**
    fc.assert(
      fc.property(programArb, (program) => {
        const layout = computeLadderLayout(program);
        checkRequiredLabels(program, layout, []);
        checkRequiredLabels(program, layout, fullMapping(program));
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('labels the three real Presets with plain-English descriptions from their Plant_Mappings', () => {
    for (const preset of PRESET_REGISTRY) {
      for (const program of [preset.faulty, preset.fixed]) {
        checkRequiredLabels(program, computeLadderLayout(program), plantMappingFor(preset.meta.id));
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Property 32: Ladder layout completeness and non-overlap
// ---------------------------------------------------------------------------

/** Two rectangles overlap when their interiors intersect; shared edges do not count. */
function boxesOverlap(a: SymbolBox, b: SymbolBox): boolean {
  return a.x < right(b) && b.x < right(a) && a.y < bottom(b) && b.y < bottom(a);
}

function checkCompletenessAndNonOverlap(program: Program, layout: LadderLayout): void {
  expect(layout.rungs).toHaveLength(program.rungs.length);

  let expectedTotal = 0;
  layout.rungs.forEach((geometry, i) => {
    const rung = need(program.rungs[i], `program rung ${i}`);
    const contactCount = flattenContacts(rung.network.path).length;
    const outputCount = rung.outputs.length;
    expectedTotal += contactCount + outputCount;

    // Exactly one box per Contact and per Output_Instruction in this Rung.
    const contactIndexes = geometry.symbolBoxes
      .filter((b) => b.kind === 'contact')
      .map((b) => need(b.contactIndex, 'contactIndex'));
    const outputIndexes = geometry.symbolBoxes
      .filter((b) => b.kind === 'output')
      .map((b) => need(b.outputIndex, 'outputIndex'));
    expect([...contactIndexes].sort((p, q) => p - q)).toEqual(
      Array.from({ length: contactCount }, (_, n) => n),
    );
    expect([...outputIndexes].sort((p, q) => p - q)).toEqual(
      Array.from({ length: outputCount }, (_, n) => n),
    );
  });

  // No other boxes exist anywhere in the layout, and no two boxes overlap (within or across rungs).
  const all = layout.rungs.flatMap((g) => g.symbolBoxes);
  expect(all).toHaveLength(expectedTotal);
  for (let a = 0; a < all.length; a += 1) {
    const boxA = need(all[a], `box ${a}`);
    expect(boxA.width).toBeGreaterThan(0);
    expect(boxA.height).toBeGreaterThan(0);
    for (let b = a + 1; b < all.length; b += 1) {
      expect(boxesOverlap(boxA, need(all[b], `box ${b}`))).toBe(false);
    }
  }
}

describe('computeLadderLayout completeness and non-overlap', () => {
  // Feature: instrument-ui, Property 32: Ladder layout completeness and non-overlap
  it('Property 32: one SymbolBox per Contact and Output_Instruction, and no two boxes overlap', () => {
    // **Validates: Requirements 6.8**
    fc.assert(
      fc.property(programArb, (program) => {
        checkCompletenessAndNonOverlap(program, computeLadderLayout(program));
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('is complete and non-overlapping for the three real Presets (faulty and fixed)', () => {
    for (const preset of PRESET_REGISTRY) {
      for (const program of [preset.faulty, preset.fixed]) {
        checkCompletenessAndNonOverlap(program, computeLadderLayout(program));
      }
    }
  });

  it('produces no boxes for a Program with no rungs', () => {
    const empty: Program = { inputs: [], bits: [], timers: [], rungs: [] };
    const layout = computeLadderLayout(empty);
    expect(layout.rungs).toHaveLength(0);
    checkCompletenessAndNonOverlap(empty, layout);
  });
});

// ---------------------------------------------------------------------------
// Property 33: Contact order matches the engine's trace order
// ---------------------------------------------------------------------------

/**
 * Asserts that, for one Rung, the layout's Contact boxes line up one-to-one with the engine's
 * real `RungTraceEntry.contacts[]`: same count, listed in the same order, and each box's
 * `contactIndex`, mnemonic, and tag label agree with the trace entry at that position.
 */
function checkContactOrder(geometry: RungGeometry, entry: RungTraceEntry): void {
  expect(geometry.index).toBe(entry.index);
  expect(geometry.id).toBe(entry.id);

  // Boxes in the order the layout lists them (not re-sorted by contactIndex).
  const contactBoxes = geometry.symbolBoxes.filter((b) => b.kind === 'contact');
  expect(contactBoxes).toHaveLength(entry.contacts.length);
  contactBoxes.forEach((box, position) => {
    const trace = need(entry.contacts[position], `trace contact ${position}`);
    expect(box.rungIndex).toBe(entry.index);
    expect(box.contactIndex).toBe(position);
    expect(box.mnemonic).toBe(trace.kind === 'XIC' ? '][' : ']/[');
    expect(box.tagLabel).toBe(formatTagRef(trace.ref));
  });
}

function checkLayoutAgainstSnapshots(
  program: Program,
  inputs: readonly InputVector[],
): void {
  const layout = computeLadderLayout(program);

  // Real telemetry path 1: replayTrace.
  const replayed = replayTrace(program, inputs);
  expect(replayed).toHaveLength(inputs.length);

  // Real telemetry path 2: stepScanCycle driven directly; must yield the same snapshots.
  let state = createInitialState(program);
  inputs.forEach((input, cycle) => {
    const result = stepScanCycle(program, state, input);
    state = result.nextState;
    const replayedSnapshot = need(replayed[cycle], `replayed step ${cycle}`).snapshot;
    expect(result.snapshot).toEqual(replayedSnapshot);

    expect(result.snapshot.rungs).toHaveLength(layout.rungs.length);
    result.snapshot.rungs.forEach((entry, rungIndex) => {
      checkContactOrder(need(layout.rungs[rungIndex], `layout rung ${rungIndex}`), entry);
    });
  });
}

describe('computeLadderLayout contact order against engine traces', () => {
  // Feature: instrument-ui, Property 33: Contact order matches the engine's trace order
  it('Property 33: contact boxes follow the contacts[] order of real RungTraceEntry values (generated Programs)', () => {
    // **Validates: Requirements 6.9**
    fc.assert(
      fc.property(
        programArb.chain((program) =>
          inputSequenceArbitrary(program, 1, 4).map((inputs) => ({ program, inputs })),
        ),
        ({ program, inputs }) => {
          checkLayoutAgainstSnapshots(program, inputs);
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('Property 33: contact boxes follow the contacts[] order of real RungTraceEntry values (the three Presets)', () => {
    // **Validates: Requirements 6.9**
    const presetPrograms = PRESET_REGISTRY.flatMap((preset) => [preset.faulty, preset.fixed]);
    expect(PRESET_REGISTRY).toHaveLength(3);
    fc.assert(
      fc.property(
        fc.constantFrom(...presetPrograms).chain((program) =>
          inputSequenceArbitrary(program, 1, 6).map((inputs) => ({ program, inputs })),
        ),
        ({ program, inputs }) => {
          checkLayoutAgainstSnapshots(program, inputs);
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('matches the trace for every Preset under all-low and all-high input sequences', () => {
    for (const preset of PRESET_REGISTRY) {
      for (const program of [preset.faulty, preset.fixed]) {
        const low: InputVector = Object.fromEntries(program.inputs.map((n) => [n, 0 as const]));
        const high: InputVector = Object.fromEntries(program.inputs.map((n) => [n, 1 as const]));
        checkLayoutAgainstSnapshots(program, [low, high, high, low]);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Property 34: Pure layout determinism (Ladder_Layout half)
// ---------------------------------------------------------------------------

describe('computeLadderLayout determinism', () => {
  // Feature: instrument-ui, Property 34: Pure layout determinism (Ladder_Layout half)
  it('Property 34: two calls with the same Program (and a structural clone) give deep-equal layouts', () => {
    // **Validates: Requirements 6.10**
    fc.assert(
      fc.property(programArb, (program) => {
        const before = JSON.stringify(program);
        const first = computeLadderLayout(program);
        const second = computeLadderLayout(program);
        const fromClone = computeLadderLayout(structuredClone(program));

        expect(second).toEqual(first);
        expect(fromClone).toEqual(first);
        expect(JSON.stringify(second)).toBe(JSON.stringify(first));
        // Pure: the input Program is not mutated.
        expect(JSON.stringify(program)).toBe(before);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('is deterministic for the three real Presets (faulty and fixed)', () => {
    for (const preset of PRESET_REGISTRY) {
      for (const program of [preset.faulty, preset.fixed]) {
        expect(computeLadderLayout(program)).toEqual(computeLadderLayout(program));
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Task 43: box labels fit their boxes (no truncation)
// ---------------------------------------------------------------------------

/** Every label line a box draws, with the font it is drawn at, resolved from the Program. */
function boxLabelLines(
  program: Program,
  box: SymbolBox,
  mapping: PlantMapping,
): { title: string; detail: string; sub: string } {
  const rung = need(program.rungs[box.rungIndex], `rung ${box.rungIndex}`);
  if (box.kind === 'contact') {
    const contact = need(
      flattenContacts(rung.network.path)[need(box.contactIndex, 'contactIndex')],
      'contact',
    );
    return {
      title: box.mnemonic,
      detail: box.tagLabel,
      sub: contactSubLabel(contact, mapping),
    };
  }
  const output = need(rung.outputs[need(box.outputIndex, 'outputIndex')], 'output');
  const sub = outputSubLabel(output, mapping);
  if (output.op === 'TON') {
    const preset = program.timers.find((t) => t.name === output.timer)?.preset ?? 0;
    const text = timerBoxText(output.timer, preset, preset);
    return { title: outputTitle(box.mnemonic, text.name), detail: text.counts, sub };
  }
  return { title: box.mnemonic, detail: box.tagLabel, sub };
}

function expectLabelsFit(program: Program, layout: LadderLayout, mapping: PlantMapping): void {
  for (const geometry of layout.rungs) {
    // Rung header text sits left of the left rail.
    const headerRoom = layout.leftRailX - 2 * RUNG_LABEL_PAD;
    expect(estimateTextWidth(`R${geometry.index}`, LADDER_FONTS.railIndex)).toBeLessThanOrEqual(
      headerRoom,
    );
    expect(estimateTextWidth(geometry.id, LADDER_FONTS.railId)).toBeLessThanOrEqual(headerRoom);

    for (const box of geometry.symbolBoxes) {
      const inner = box.width - 2 * BOX_TEXT_PAD;
      const { title, detail, sub } = boxLabelLines(program, box, mapping);
      expect(estimateTextWidth(title, titleFontPx(title))).toBeLessThanOrEqual(inner);
      expect(estimateTextWidth(detail, LADDER_FONTS.detail)).toBeLessThanOrEqual(inner);
      // The plain-English sub-label wraps to at most two lines at the nominal size, each fitting.
      const fit = fitSubLabel(sub, inner);
      expect(fit.fontPx).toBe(LADDER_FONTS.sub);
      expect(fit.lines.length).toBeLessThanOrEqual(2);
      for (const line of fit.lines) {
        expect(estimateTextWidth(line, fit.fontPx)).toBeLessThanOrEqual(inner);
      }
      expect(fit.lines.join(' ')).toBe(sub);
    }
  }
}

describe('computeLadderLayout label fit', () => {
  it('sizes every box of the three Presets (faulty and fixed) to its longest label line', () => {
    for (const preset of PRESET_REGISTRY) {
      const mapping = plantMappingFor(preset.meta.id);
      for (const program of [preset.faulty, preset.fixed]) {
        for (const m of [[], mapping]) {
          expectLabelsFit(program, computeLadderLayout(program, m), m);
        }
      }
    }
  });

  it('fits `TON <timer>` for every timer of every Preset in its output box', () => {
    let tonBoxes = 0;
    for (const preset of PRESET_REGISTRY) {
      for (const program of [preset.faulty, preset.fixed]) {
        const layout = computeLadderLayout(program);
        for (const box of layout.rungs.flatMap((r) => r.symbolBoxes)) {
          if (box.mnemonic !== 'TON') continue;
          tonBoxes += 1;
          const title = `TON ${box.tagLabel}`;
          expect(box.width - 2 * BOX_TEXT_PAD).toBeGreaterThanOrEqual(
            estimateTextWidth(title, titleFontPx(title)),
          );
        }
      }
    }
    expect(tonBoxes).toBeGreaterThan(0);
  });

  it('widens boxes and rails for long names, keeping rails connected and the layout sized to them', () => {
    const longName = 'Extremely_Long_Tag_Name_For_Layout_Test';
    const program: Program = {
      inputs: [longName],
      bits: ['Out'],
      timers: [{ name: 'Very_Long_Timer_Name_Here', preset: 12345 }],
      rungs: [
        {
          id: 'a_rung_id_that_is_quite_long',
          network: {
            path: {
              elements: [
                { type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: longName } } },
              ],
            },
          },
          outputs: [{ op: 'TON', timer: 'Very_Long_Timer_Name_Here' }, { op: 'OTE', target: 'Out' }],
        },
      ],
    };
    const layout = computeLadderLayout(program);
    expectLabelsFit(program, layout, []);
    const box = need(layout.rungs[0]?.symbolBoxes.find((b) => b.kind === 'contact'), 'contact');
    expect(box.width).toBeGreaterThan(LADDER_METRICS.contactBoxWidth);
    expect(layout.leftRailX).toBeGreaterThan(LADDER_METRICS.labelWidth);
    expect(layout.width).toBe(layout.rightRailX + LADDER_METRICS.rightMargin);
    for (const wire of need(layout.rungs[0], 'rung').wires) {
      expect(Math.min(wire.x1, wire.x2)).toBeGreaterThanOrEqual(layout.leftRailX);
      expect(Math.max(wire.x1, wire.x2)).toBeLessThanOrEqual(layout.rightRailX);
    }
    // Series wiring: the contact's output wire ends where the output bus begins.
    const outputs = need(layout.rungs[0], 'rung').symbolBoxes.filter((b) => b.kind === 'output');
    expect(outputs.length).toBe(2);
    for (const o of outputs) {
      expect(o.x + o.width).toBeLessThanOrEqual(layout.rightRailX);
    }
  });

  it('Property: every generated Program lays out with all labels fitting', () => {
    fc.assert(
      fc.property(programArb, (program) => {
        expectLabelsFit(program, computeLadderLayout(program), []);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('wrapText never produces a line wider than the limit and preserves the words', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z_]{1,12}( [A-Za-z_]{1,12}){0,5}$/),
        fc.integer({ min: 8, max: 120 }),
        (text, maxWidth) => {
          const lines = wrapText(text, 9, maxWidth);
          for (const line of lines) {
            expect(estimateTextWidth(line, 9)).toBeLessThanOrEqual(Math.max(maxWidth, 6));
          }
          expect(lines.join('').replace(/ /g, '')).toBe(text.replace(/ /g, ''));
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});
