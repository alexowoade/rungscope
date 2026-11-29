/**
 * Plain_English_Describer tests.
 *
 * Property 40: describer correctness, totality, and determinism. For all Contacts,
 * Output_Instructions, Timer status bits, and Plant_Mappings, the sentence states the documented
 * meaning of each opcode, names each tag by its Plant_Mapping label (or the underscore-replaced
 * tag name), names EN/TT/DN as "enabled"/"timing"/"done", and is non-empty and identical across
 * repeated calls with identical arguments.
 *
 * **Validates: Requirements 8.1, 8.2, 8.3, 8.6**
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type {
  Bit,
  Contact,
  ContactElement,
  OutputInstruction,
  PlcState,
  Program,
  TagRef,
  TimerDecl,
  TimerState,
  TimerStatusBit,
} from '../../src/plc/index';
import {
  describeContact,
  describeOutput,
  describeTooltip,
  tagLabel,
  timerStatusLabel,
} from '../../src/ui/plainEnglish';
import type { TooltipSymbolBox } from '../../src/ui/plainEnglish';
import { PLANT_MAPPINGS } from '../../src/ui/plantMapping';
import type { PlantIndicatorSpec, PlantMapping } from '../../src/ui/plantMapping';

const SEED = 4040;
const NUM_RUNS = 200;

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const NAME_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_'.split('');

/** Tag names: identifier-like, often containing underscores. */
const tagNameArb: fc.Arbitrary<string> = fc.string({
  unit: fc.constantFrom(...NAME_CHARS),
  minLength: 1,
  maxLength: 12,
});

const LABEL_WORDS = ['Safety', 'Gate', 'Conveyor', 'Motor', 'Heater', 'Valve', 'Sensor', 'Pump'];

/** Non-empty plain-English labels built from words, so they never mimic template text. */
const labelArb: fc.Arbitrary<string> = fc
  .array(fc.constantFrom(...LABEL_WORDS), { minLength: 1, maxLength: 3 })
  .map((words) => words.join(' '));

const indicatorSpecArb: fc.Arbitrary<PlantIndicatorSpec> = fc.record({
  tag: tagNameArb,
  label: labelArb,
  kind: fc.constantFrom<'input' | 'bit'>('input', 'bit'),
});

const generatedMappingArb: fc.Arbitrary<PlantMapping> = fc.array(indicatorSpecArb, {
  minLength: 0,
  maxLength: 5,
});

const presetMappingArb: fc.Arbitrary<PlantMapping> = fc.constantFrom(
  ...Object.values(PLANT_MAPPINGS),
);

const mappingArb: fc.Arbitrary<PlantMapping> = fc.oneof(
  { weight: 3, arbitrary: generatedMappingArb },
  { weight: 1, arbitrary: presetMappingArb },
);

/** A mapping paired with a tag name that is either mapped (when possible) or arbitrary. */
const mappingAndTagArb: fc.Arbitrary<{ mapping: PlantMapping; tag: string }> = mappingArb.chain(
  (mapping) => {
    const tagArb: fc.Arbitrary<string> =
      mapping.length === 0
        ? tagNameArb
        : fc.oneof(tagNameArb, fc.constantFrom(...mapping.map((spec) => spec.tag)));
    return tagArb.map((tag) => ({ mapping, tag }));
  },
);

const statusArb: fc.Arbitrary<TimerStatusBit> = fc.constantFrom<TimerStatusBit>('EN', 'TT', 'DN');

/** Expected label per Req 8.2, computed independently of the implementation. */
function expectedLabel(tag: string, mapping: PlantMapping): string {
  const hit = mapping.find((spec) => spec.tag === tag);
  return hit !== undefined ? hit.label : tag.replace(/_/g, ' ');
}

// ---------------------------------------------------------------------------
// Property 40
// ---------------------------------------------------------------------------

describe('Property 40: Plain_English_Describer correctness, totality, and determinism', () => {
  it('tagLabel uses the Plant_Mapping label when present, else underscores become spaces', () => {
    fc.assert(
      fc.property(mappingAndTagArb, ({ mapping, tag }) => {
        const label = tagLabel(tag, mapping);
        expect(label).toBe(expectedLabel(tag, mapping));
        expect(label.length).toBeGreaterThan(0);
        if (!mapping.some((spec) => spec.tag === tag)) {
          expect(label.includes('_')).toBe(false);
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('timerStatusLabel names EN, TT, DN as enabled, timing, done', () => {
    fc.assert(
      fc.property(statusArb, (status) => {
        const expected = { EN: 'enabled', TT: 'timing', DN: 'done' }[status];
        expect(timerStatusLabel(status)).toBe(expected);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('XIC/XIO sentences state the documented meaning and name a plain tag by its label', () => {
    fc.assert(
      fc.property(
        mappingAndTagArb,
        fc.constantFrom<'XIC' | 'XIO'>('XIC', 'XIO'),
        ({ mapping, tag }, kind) => {
          const ref: TagRef = { sort: 'tag', name: tag };
          const contact: Contact = { kind, ref };
          const text = describeContact(contact, mapping);
          const label = expectedLabel(tag, mapping);
          expect(text.length).toBeGreaterThan(0);
          expect(text.startsWith('Power passes while ')).toBe(true);
          expect(text.includes(label)).toBe(true);
          if (kind === 'XIC') {
            expect(text.endsWith(' is ON.')).toBe(true);
          } else {
            expect(text.endsWith(' is OFF.')).toBe(true);
          }
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('contacts on Timer status bits name the status word and the timer label', () => {
    fc.assert(
      fc.property(
        mappingAndTagArb,
        statusArb,
        fc.constantFrom<'XIC' | 'XIO'>('XIC', 'XIO'),
        ({ mapping, tag }, status, kind) => {
          const contact: Contact = { kind, ref: { sort: 'timer', name: tag, status } };
          const text = describeContact(contact, mapping);
          const word = { EN: 'enabled', TT: 'timing', DN: 'done' }[status];
          expect(text.includes(word)).toBe(true);
          expect(text.includes(expectedLabel(tag, mapping))).toBe(true);
          expect(text.endsWith(kind === 'XIC' ? ' is ON.' : ' is OFF.')).toBe(true);
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('XIC and XIO sentences differ for the same reference', () => {
    fc.assert(
      fc.property(mappingAndTagArb, ({ mapping, tag }) => {
        const ref: TagRef = { sort: 'tag', name: tag };
        const xic = describeContact({ kind: 'XIC', ref }, mapping);
        const xio = describeContact({ kind: 'XIO', ref }, mapping);
        expect(xic).not.toBe(xio);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('coil and TON sentences state the documented meaning and name the target by its label', () => {
    const timerDeclArb = (name: string): fc.Arbitrary<TimerDecl | undefined> =>
      fc.oneof(
        fc.constant<TimerDecl | undefined>(undefined),
        fc.integer({ min: 1, max: 1000 }).map((preset): TimerDecl => ({ name, preset })),
      );

    fc.assert(
      fc.property(
        mappingAndTagArb.chain(({ mapping, tag }) =>
          fc.tuple(
            fc.constant(mapping),
            fc.constant(tag),
            fc.constantFrom<'OTE' | 'OTL' | 'OTU' | 'TON'>('OTE', 'OTL', 'OTU', 'TON'),
            timerDeclArb(tag),
          ),
        ),
        ([mapping, tag, op, decl]) => {
          const output: OutputInstruction =
            op === 'TON' ? { op: 'TON', timer: tag } : { op, target: tag };
          const text = describeOutput(output, decl, mapping);
          const label = expectedLabel(tag, mapping);
          expect(text.length).toBeGreaterThan(0);
          expect(text.includes(label)).toBe(true);
          switch (op) {
            case 'OTE':
              expect(text.includes('turned ON while the rung has power and OFF otherwise')).toBe(
                true,
              );
              break;
            case 'OTL':
              expect(text.includes('latched ON when the rung has power')).toBe(true);
              expect(text.includes('stays ON until')).toBe(true);
              expect(text.includes('unlatched')).toBe(true);
              break;
            case 'OTU':
              expect(text.includes('unlatched OFF when the rung has power')).toBe(true);
              expect(text.includes('otherwise unchanged')).toBe(true);
              break;
            case 'TON':
              expect(text.includes('counts one scan per cycle while the rung has power')).toBe(
                true,
              );
              expect(text.includes('reports done after')).toBe(true);
              expect(text.includes('resets to zero when power is lost')).toBe(true);
              if (decl !== undefined) {
                expect(text.includes(`${decl.preset} scans`)).toBe(true);
              }
              break;
          }
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('is total and deterministic: identical (even deep-cloned) arguments give equal non-empty text', () => {
    const refArb: fc.Arbitrary<TagRef> = fc.oneof(
      tagNameArb.map((name): TagRef => ({ sort: 'tag', name })),
      fc
        .tuple(tagNameArb, statusArb)
        .map(([name, status]): TagRef => ({ sort: 'timer', name, status })),
    );
    const contactArb: fc.Arbitrary<Contact> = fc.record({
      kind: fc.constantFrom<'XIC' | 'XIO'>('XIC', 'XIO'),
      ref: refArb,
    });
    const outputArb: fc.Arbitrary<OutputInstruction> = fc.oneof(
      fc
        .tuple(fc.constantFrom<'OTE' | 'OTL' | 'OTU'>('OTE', 'OTL', 'OTU'), tagNameArb)
        .map(([op, target]): OutputInstruction => ({ op, target })),
      tagNameArb.map((timer): OutputInstruction => ({ op: 'TON', timer })),
    );
    const declArb: fc.Arbitrary<TimerDecl | undefined> = fc.oneof(
      fc.constant<TimerDecl | undefined>(undefined),
      fc.record({ name: tagNameArb, preset: fc.integer({ min: 1, max: 1000 }) }),
    );

    fc.assert(
      fc.property(mappingArb, contactArb, outputArb, declArb, (mapping, contact, output, decl) => {
        const c1 = describeContact(contact, mapping);
        const c2 = describeContact(structuredClone(contact), structuredClone(mapping));
        expect(c1.length).toBeGreaterThan(0);
        expect(c2).toBe(c1);
        expect(describeContact(contact, mapping)).toBe(c1);

        const o1 = describeOutput(output, decl, mapping);
        const o2 = describeOutput(
          structuredClone(output),
          decl === undefined ? undefined : structuredClone(decl),
          structuredClone(mapping),
        );
        expect(o1.length).toBeGreaterThan(0);
        expect(o2).toBe(o1);
        expect(describeOutput(output, decl, mapping)).toBe(o1);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 41
// ---------------------------------------------------------------------------

const T_INPUTS = ['in_0', 'in_1', 'in_2'] as const;
const T_BITS = ['out_a', 'out_b', 'out_c'] as const;
const T_TIMERS = ['tmr_a', 'tmr_b'] as const;
const T_COILS = ['OTE', 'OTL', 'OTU'] as const;

const bitArb: fc.Arbitrary<Bit> = fc.constantFrom<Bit>(0, 1);

/** Contact references over the declared pool: input tags, bit tags, and Timer status bits. */
const poolRefArb: fc.Arbitrary<TagRef> = fc.oneof(
  fc.constantFrom(...T_INPUTS, ...T_BITS).map((name): TagRef => ({ sort: 'tag', name })),
  fc
    .tuple(fc.constantFrom(...T_TIMERS), statusArb)
    .map(([name, status]): TagRef => ({ sort: 'timer', name, status })),
);

const poolContactArb: fc.Arbitrary<Contact> = fc.record({
  kind: fc.constantFrom<'XIC' | 'XIO'>('XIC', 'XIO'),
  ref: poolRefArb,
});

/** A branch whose paths are flat lists of contacts; every path has at least one contact. */
const poolElementArb: fc.Arbitrary<ContactElement> = fc.oneof(
  poolContactArb.map((contact): ContactElement => ({ type: 'contact', contact })),
  fc
    .array(fc.array(poolContactArb, { minLength: 1, maxLength: 2 }), { minLength: 1, maxLength: 3 })
    .map(
      (paths): ContactElement => ({
        type: 'branch',
        branch: {
          paths: paths.map((contacts) => ({
            elements: contacts.map((contact): ContactElement => ({ type: 'contact', contact })),
          })),
        },
      }),
    ),
);

const poolOutputArb: fc.Arbitrary<OutputInstruction> = fc.oneof(
  fc
    .tuple(fc.constantFrom(...T_COILS), fc.constantFrom(...T_BITS))
    .map(([op, target]): OutputInstruction => ({ op, target })),
  fc.constantFrom(...T_TIMERS).map((timer): OutputInstruction => ({ op: 'TON', timer })),
);

/** Mapping entries over the pool tags, plus the real preset mappings, plus the empty mapping. */
const poolMappingArb: fc.Arbitrary<PlantMapping> = fc.oneof(
  fc.array(
    fc.record({
      tag: fc.constantFrom<string>(...T_INPUTS, ...T_BITS, ...T_TIMERS),
      label: labelArb,
      kind: fc.constantFrom<'input' | 'bit'>('input', 'bit'),
    }),
    { minLength: 0, maxLength: 6 },
  ),
  presetMappingArb,
);

interface TooltipScenario {
  readonly program: Program;
  readonly state: PlcState;
  readonly mapping: PlantMapping;
}

const tooltipScenarioArb: fc.Arbitrary<TooltipScenario> = fc
  .record({
    timers: fc.tuple(
      ...T_TIMERS.map(() =>
        fc.record({
          preset: fc.integer({ min: 1, max: 50 }),
          accSeed: fc.nat(),
          EN: bitArb,
          TT: bitArb,
          DN: bitArb,
        }),
      ),
    ),
    inputValues: fc.tuple(...T_INPUTS.map(() => bitArb)),
    bitValues: fc.tuple(...T_BITS.map(() => bitArb)),
    rungs: fc.array(
      fc.record({
        elements: fc.array(poolElementArb, { minLength: 1, maxLength: 4 }),
        outputs: fc.array(poolOutputArb, { minLength: 1, maxLength: 3 }),
      }),
      { minLength: 1, maxLength: 4 },
    ),
    mapping: poolMappingArb,
  })
  .map(({ timers, inputValues, bitValues, rungs, mapping }): TooltipScenario => {
    const decls: TimerDecl[] = T_TIMERS.map((name, i) => ({
      name,
      preset: timers[i]?.preset ?? 1,
    }));
    const timerStates: Record<string, TimerState> = {};
    T_TIMERS.forEach((name, i) => {
      const t = timers[i];
      if (t !== undefined) {
        timerStates[name] = {
          EN: t.EN,
          TT: t.TT,
          DN: t.DN,
          acc: t.accSeed % (t.preset + 1),
          preset: t.preset,
        };
      }
    });
    const inputImage: Record<string, Bit> = {};
    T_INPUTS.forEach((name, i) => {
      inputImage[name] = inputValues[i] ?? 0;
    });
    const bits: Record<string, Bit> = {};
    T_BITS.forEach((name, i) => {
      bits[name] = bitValues[i] ?? 0;
    });
    const program: Program = {
      inputs: [...T_INPUTS],
      bits: [...T_BITS],
      timers: decls,
      rungs: rungs.map((r, i) => ({
        id: `rung_${i}`,
        network: { path: { elements: r.elements } },
        outputs: r.outputs,
      })),
    };
    return { program, state: { inputImage, bits, timers: timerStates, scan: 0 }, mapping };
  });

/** Contacts of a generated element list in left-to-right, branch-path-by-path order. */
function flattenContacts(elements: readonly ContactElement[]): Contact[] {
  const out: Contact[] = [];
  for (const el of elements) {
    if (el.type === 'contact') {
      out.push(el.contact);
    } else {
      for (const path of el.branch.paths) {
        out.push(...flattenContacts(path.elements));
      }
    }
  }
  return out;
}

function bitWord(v: Bit): string {
  return v === 1 ? 'ON (1)' : 'OFF (0)';
}

/** Value of the tag a contact reference examines, read independently from the state record. */
function expectedRefValue(state: PlcState, ref: TagRef): Bit {
  if (ref.sort === 'timer') {
    return state.timers[ref.name]?.[ref.status] ?? 0;
  }
  return state.inputImage[ref.name] ?? state.bits[ref.name] ?? 0;
}

describe('Property 41: Tooltip content assembly', () => {
  it('contact tooltips contain the mnemonic, the description, and the examined value', () => {
    fc.assert(
      fc.property(tooltipScenarioArb, fc.nat(), fc.nat(), ({ program, state, mapping }, a, b) => {
        const rungIndex = a % program.rungs.length;
        const rung = program.rungs[rungIndex];
        expect(rung).toBeDefined();
        if (rung === undefined) return;
        const contacts = flattenContacts(rung.network.path.elements);
        const contactIndex = b % contacts.length;
        const contact = contacts[contactIndex];
        expect(contact).toBeDefined();
        if (contact === undefined) return;

        const box: TooltipSymbolBox = { rungIndex, contactIndex, mnemonic: contact.kind };
        const text = describeTooltip('contact', box, program, mapping, state);

        expect(text.includes(contact.kind)).toBe(true);
        expect(text.includes(describeContact(contact, mapping))).toBe(true);
        expect(text.includes(expectedLabel(contact.ref.name, mapping))).toBe(true);
        expect(text.includes(`Current value: ${bitWord(expectedRefValue(state, contact.ref))}`)).toBe(
          true,
        );
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('output tooltips contain the mnemonic, the description, and the target value', () => {
    fc.assert(
      fc.property(tooltipScenarioArb, fc.nat(), fc.nat(), ({ program, state, mapping }, a, b) => {
        const rungIndex = a % program.rungs.length;
        const rung = program.rungs[rungIndex];
        expect(rung).toBeDefined();
        if (rung === undefined) return;
        const outputIndex = b % rung.outputs.length;
        const output = rung.outputs[outputIndex];
        expect(output).toBeDefined();
        if (output === undefined) return;

        const box: TooltipSymbolBox = { rungIndex, outputIndex, mnemonic: output.op };
        const text = describeTooltip('output', box, program, mapping, state);

        expect(text.includes(output.op)).toBe(true);
        if (output.op === 'TON') {
          const decl = program.timers.find((t) => t.name === output.timer);
          const timer = state.timers[output.timer];
          expect(timer).toBeDefined();
          if (timer === undefined) return;
          expect(text.includes(describeOutput(output, decl, mapping))).toBe(true);
          expect(text.includes(expectedLabel(output.timer, mapping))).toBe(true);
          expect(text.includes(`ACC=${timer.acc}`)).toBe(true);
          expect(text.includes(`PRE=${timer.preset}`)).toBe(true);
          expect(text.includes(`EN=${timer.EN}`)).toBe(true);
          expect(text.includes(`TT=${timer.TT}`)).toBe(true);
          expect(text.includes(`DN=${timer.DN}`)).toBe(true);
        } else {
          expect(text.includes(describeOutput(output, undefined, mapping))).toBe(true);
          expect(text.includes(expectedLabel(output.target, mapping))).toBe(true);
          expect(
            text.includes(`Current value: ${bitWord(state.bits[output.target] ?? 0)}`),
          ).toBe(true);
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('tooltip text is total: an unresolvable box still yields the mnemonic without throwing', () => {
    fc.assert(
      fc.property(
        tooltipScenarioArb,
        fc.constantFrom<'contact' | 'output'>('contact', 'output'),
        fc.constantFrom('XIC', 'XIO', 'OTE', 'OTL', 'OTU', 'TON'),
        ({ program, state, mapping }, kind, mnemonic) => {
          const missingRung: TooltipSymbolBox = {
            rungIndex: program.rungs.length,
            contactIndex: 0,
            outputIndex: 0,
            mnemonic,
          };
          const noIndex: TooltipSymbolBox = { rungIndex: 0, mnemonic };
          for (const box of [missingRung, noIndex]) {
            const text = describeTooltip(kind, box, program, mapping, state);
            expect(text.includes(mnemonic)).toBe(true);
          }
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Unit tests: every opcode and every Timer status bit (Requirements 8.1, 8.2, 8.3, 19.6)
// ---------------------------------------------------------------------------

describe('Plain_English_Describer unit tests: opcodes and Timer status bits', () => {
  const mapping: PlantMapping = [
    { tag: 'safety_gate', label: 'Safety Gate', kind: 'input' },
    { tag: 'conveyor_motor', label: 'Conveyor Motor', kind: 'bit' },
    { tag: 'delay', label: 'Start Delay', kind: 'bit' },
  ];
  const empty: PlantMapping = [];

  describe('contacts', () => {
    it('XIC: power passes while the mapped tag is ON', () => {
      const contact: Contact = { kind: 'XIC', ref: { sort: 'tag', name: 'safety_gate' } };
      expect(describeContact(contact, mapping)).toBe('Power passes while Safety Gate is ON.');
    });

    it('XIO: power passes while the mapped tag is OFF', () => {
      const contact: Contact = { kind: 'XIO', ref: { sort: 'tag', name: 'safety_gate' } };
      expect(describeContact(contact, mapping)).toBe('Power passes while Safety Gate is OFF.');
    });

    it('XIC/XIO fall back to the tag name with underscores replaced by spaces', () => {
      const xic: Contact = { kind: 'XIC', ref: { sort: 'tag', name: 'start_push_button' } };
      const xio: Contact = { kind: 'XIO', ref: { sort: 'tag', name: 'start_push_button' } };
      expect(describeContact(xic, empty)).toBe('Power passes while start push button is ON.');
      expect(describeContact(xio, empty)).toBe('Power passes while start push button is OFF.');
    });

    it('XIC on each Timer status bit names enabled, timing, and done', () => {
      const en: Contact = { kind: 'XIC', ref: { sort: 'timer', name: 'delay', status: 'EN' } };
      const tt: Contact = { kind: 'XIC', ref: { sort: 'timer', name: 'delay', status: 'TT' } };
      const dn: Contact = { kind: 'XIC', ref: { sort: 'timer', name: 'delay', status: 'DN' } };
      expect(describeContact(en, mapping)).toBe(
        'Power passes while the enabled bit of timer Start Delay is ON.',
      );
      expect(describeContact(tt, mapping)).toBe(
        'Power passes while the timing bit of timer Start Delay is ON.',
      );
      expect(describeContact(dn, mapping)).toBe(
        'Power passes while the done bit of timer Start Delay is ON.',
      );
    });

    it('XIO on each Timer status bit names enabled, timing, and done', () => {
      const en: Contact = { kind: 'XIO', ref: { sort: 'timer', name: 'delay', status: 'EN' } };
      const tt: Contact = { kind: 'XIO', ref: { sort: 'timer', name: 'delay', status: 'TT' } };
      const dn: Contact = { kind: 'XIO', ref: { sort: 'timer', name: 'delay', status: 'DN' } };
      expect(describeContact(en, mapping)).toBe(
        'Power passes while the enabled bit of timer Start Delay is OFF.',
      );
      expect(describeContact(tt, mapping)).toBe(
        'Power passes while the timing bit of timer Start Delay is OFF.',
      );
      expect(describeContact(dn, mapping)).toBe(
        'Power passes while the done bit of timer Start Delay is OFF.',
      );
    });

    it('a Timer status contact with no mapping entry uses the underscore-replaced timer name', () => {
      const contact: Contact = {
        kind: 'XIC',
        ref: { sort: 'timer', name: 'purge_timer', status: 'DN' },
      };
      expect(describeContact(contact, empty)).toBe(
        'Power passes while the done bit of timer purge timer is ON.',
      );
    });
  });

  describe('outputs', () => {
    it('OTE: tag is turned ON while the rung has power and OFF otherwise', () => {
      const output: OutputInstruction = { op: 'OTE', target: 'conveyor_motor' };
      expect(describeOutput(output, undefined, mapping)).toBe(
        'Conveyor Motor is turned ON while the rung has power and OFF otherwise.',
      );
    });

    it('OTL: tag is latched ON when the rung has power and stays ON until unlatched', () => {
      const output: OutputInstruction = { op: 'OTL', target: 'conveyor_motor' };
      expect(describeOutput(output, undefined, mapping)).toBe(
        'Conveyor Motor is latched ON when the rung has power and stays ON until it is unlatched.',
      );
    });

    it('OTU: tag is unlatched OFF when the rung has power and otherwise unchanged', () => {
      const output: OutputInstruction = { op: 'OTU', target: 'conveyor_motor' };
      expect(describeOutput(output, undefined, mapping)).toBe(
        'Conveyor Motor is unlatched OFF when the rung has power and is otherwise unchanged.',
      );
    });

    it('OTE/OTL/OTU use the underscore-replaced name when the tag is unmapped', () => {
      expect(describeOutput({ op: 'OTE', target: 'alarm_horn' }, undefined, empty)).toBe(
        'alarm horn is turned ON while the rung has power and OFF otherwise.',
      );
      expect(describeOutput({ op: 'OTL', target: 'alarm_horn' }, undefined, empty)).toBe(
        'alarm horn is latched ON when the rung has power and stays ON until it is unlatched.',
      );
      expect(describeOutput({ op: 'OTU', target: 'alarm_horn' }, undefined, empty)).toBe(
        'alarm horn is unlatched OFF when the rung has power and is otherwise unchanged.',
      );
    });

    it('TON with a declaration reports done after PRE scans', () => {
      const output: OutputInstruction = { op: 'TON', timer: 'delay' };
      const decl: TimerDecl = { name: 'delay', preset: 3 };
      expect(describeOutput(output, decl, mapping)).toBe(
        'Timer Start Delay counts one scan per cycle while the rung has power, ' +
          'reports done after 3 scans, and resets to zero when power is lost.',
      );
    });

    it('TON without a declaration falls back to the generic preset wording', () => {
      const output: OutputInstruction = { op: 'TON', timer: 'purge_timer' };
      expect(describeOutput(output, undefined, empty)).toBe(
        'Timer purge timer counts one scan per cycle while the rung has power, ' +
          'reports done after its preset number of scans, and resets to zero when power is lost.',
      );
    });
  });

  describe('labels', () => {
    it('timerStatusLabel maps EN, TT, DN to enabled, timing, done', () => {
      expect(timerStatusLabel('EN')).toBe('enabled');
      expect(timerStatusLabel('TT')).toBe('timing');
      expect(timerStatusLabel('DN')).toBe('done');
    });

    it('tagLabel prefers the mapping label and otherwise replaces every underscore', () => {
      expect(tagLabel('safety_gate', mapping)).toBe('Safety Gate');
      expect(tagLabel('a_b_c', empty)).toBe('a b c');
      expect(tagLabel('plain', empty)).toBe('plain');
    });
  });

  describe('tooltips for each opcode', () => {
    const program: Program = {
      inputs: ['safety_gate'],
      bits: ['conveyor_motor', 'latch_bit'],
      timers: [{ name: 'delay', preset: 3 }],
      rungs: [
        {
          id: 'r0',
          network: {
            path: {
              elements: [
                {
                  type: 'contact',
                  contact: { kind: 'XIC', ref: { sort: 'tag', name: 'safety_gate' } },
                },
                {
                  type: 'contact',
                  contact: { kind: 'XIO', ref: { sort: 'timer', name: 'delay', status: 'DN' } },
                },
              ],
            },
          },
          outputs: [
            { op: 'OTE', target: 'conveyor_motor' },
            { op: 'OTL', target: 'latch_bit' },
            { op: 'OTU', target: 'latch_bit' },
            { op: 'TON', timer: 'delay' },
          ],
        },
      ],
    };
    const state: PlcState = {
      inputImage: { safety_gate: 1 },
      bits: { conveyor_motor: 0, latch_bit: 1 },
      timers: { delay: { EN: 1, TT: 1, DN: 0, acc: 2, preset: 3 } },
      scan: 0,
    };

    it('XIC tooltip carries mnemonic, description, and the tag value', () => {
      const text = describeTooltip(
        'contact',
        { rungIndex: 0, contactIndex: 0, mnemonic: 'XIC' },
        program,
        mapping,
        state,
      );
      expect(text).toBe('XIC: Power passes while Safety Gate is ON. Current value: ON (1).');
    });

    it('XIO tooltip on a Timer DN bit reads the status bit value', () => {
      const text = describeTooltip(
        'contact',
        { rungIndex: 0, contactIndex: 1, mnemonic: 'XIO' },
        program,
        mapping,
        state,
      );
      expect(text).toBe(
        'XIO: Power passes while the done bit of timer Start Delay is OFF. Current value: OFF (0).',
      );
    });

    it('OTE, OTL, and OTU tooltips carry mnemonic, description, and the target value', () => {
      const ote = describeTooltip(
        'output',
        { rungIndex: 0, outputIndex: 0, mnemonic: 'OTE' },
        program,
        mapping,
        state,
      );
      expect(ote).toBe(
        'OTE: Conveyor Motor is turned ON while the rung has power and OFF otherwise. ' +
          'Current value: OFF (0).',
      );
      const otl = describeTooltip(
        'output',
        { rungIndex: 0, outputIndex: 1, mnemonic: 'OTL' },
        program,
        mapping,
        state,
      );
      expect(otl).toBe(
        'OTL: latch bit is latched ON when the rung has power and stays ON until it is unlatched. ' +
          'Current value: ON (1).',
      );
      const otu = describeTooltip(
        'output',
        { rungIndex: 0, outputIndex: 2, mnemonic: 'OTU' },
        program,
        mapping,
        state,
      );
      expect(otu).toBe(
        'OTU: latch bit is unlatched OFF when the rung has power and is otherwise unchanged. ' +
          'Current value: ON (1).',
      );
    });

    it('TON tooltip carries ACC/PRE and the EN, TT, DN status bits', () => {
      const text = describeTooltip(
        'output',
        { rungIndex: 0, outputIndex: 3, mnemonic: 'TON' },
        program,
        mapping,
        state,
      );
      expect(text).toBe(
        'TON: Timer Start Delay counts one scan per cycle while the rung has power, ' +
          'reports done after 3 scans, and resets to zero when power is lost. ' +
          'Current value: ACC=2/PRE=3 (EN=1 TT=1 DN=0).',
      );
    });

    it('an unresolvable box yields the mnemonic and a no-instruction note', () => {
      const text = describeTooltip('output', { rungIndex: 9, outputIndex: 0, mnemonic: 'OTE' }, program, mapping, state);
      expect(text).toBe('OTE: no matching instruction.');
    });
  });
});
