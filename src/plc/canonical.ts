/**
 * Canonical_Serializer and deserializer for ladder Programs.
 *
 * The canonical form is compact JSON with object keys sorted by code-unit order and
 * the tag declarations of each category (inputs, bits, timers) sorted by name. Rung
 * order, contact order, branch structure, and output order are preserved. The output
 * depends only on the Program's semantic content, never on object key insertion order
 * or tag declaration order, so it is a stable input for the Circuit_Digest.
 *
 * `deserializeProgram` is a trust boundary: it parses text to `unknown` and checks
 * every field's shape before building a typed Program. It does not run the
 * Program_Validator; structural rules (unknown tags, duplicate ids, preset ranges)
 * remain the validator's job.
 *
 * Pure TypeScript, no DOM, no Node built-ins.
 *
 * Requirements: 6.3, 6.4, 6.8
 */

import type {
  Branch,
  Contact,
  ContactElement,
  ContactKind,
  ContactNetwork,
  OutputInstruction,
  Program,
  Rung,
  SeriesPath,
  TagRef,
  TimerDecl,
  TimerStatusBit,
} from './types';

// ---------------------------------------------------------------------------
// Canonical JSON value model
// ---------------------------------------------------------------------------

type JsonValue =
  | string
  | number
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** Locale-independent code-unit comparison, so ordering is identical on every runtime. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isJsonArray(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value);
}

/** Serializes a JsonValue with object keys in sorted order and no whitespace. */
function stringifyCanonical(value: JsonValue): string {
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Cannot serialize non-finite number ${String(value)}.`);
    }
    return JSON.stringify(value);
  }
  if (isJsonArray(value)) {
    return `[${value.map(stringifyCanonical).join(',')}]`;
  }
  const keys = Object.keys(value).sort(compareStrings);
  const parts = keys.map((key) => {
    const child = value[key];
    if (child === undefined) {
      throw new Error(`Missing value for key "${key}".`);
    }
    return `${JSON.stringify(key)}:${stringifyCanonical(child)}`;
  });
  return `{${parts.join(',')}}`;
}

// ---------------------------------------------------------------------------
// Program -> JsonValue (reads only known fields, by discriminant)
// ---------------------------------------------------------------------------

function refToJson(ref: TagRef): JsonValue {
  return ref.sort === 'tag'
    ? { sort: 'tag', name: ref.name }
    : { sort: 'timer', name: ref.name, status: ref.status };
}

function contactToJson(contact: Contact): JsonValue {
  return { kind: contact.kind, ref: refToJson(contact.ref) };
}

function elementToJson(element: ContactElement): JsonValue {
  return element.type === 'contact'
    ? { type: 'contact', contact: contactToJson(element.contact) }
    : { type: 'branch', branch: { paths: element.branch.paths.map(pathToJson) } };
}

function pathToJson(path: SeriesPath): JsonValue {
  return { elements: path.elements.map(elementToJson) };
}

function outputToJson(output: OutputInstruction): JsonValue {
  return output.op === 'TON'
    ? { op: 'TON', timer: output.timer }
    : { op: output.op, target: output.target };
}

function rungToJson(rung: Rung): JsonValue {
  return {
    id: rung.id,
    network: { path: pathToJson(rung.network.path) },
    outputs: rung.outputs.map(outputToJson),
  };
}

function compareTimers(a: TimerDecl, b: TimerDecl): number {
  const byName = compareStrings(a.name, b.name);
  return byName !== 0 ? byName : a.preset - b.preset;
}

function programToJson(program: Program): JsonValue {
  return {
    inputs: [...program.inputs].sort(compareStrings),
    bits: [...program.bits].sort(compareStrings),
    timers: [...program.timers]
      .sort(compareTimers)
      .map((t): JsonValue => ({ name: t.name, preset: t.preset })),
    rungs: program.rungs.map(rungToJson),
  };
}

/**
 * Converts a Program to its canonical string. Never mutates the Program.
 * Throws only if a Timer preset is not a finite number (not representable in JSON).
 */
export function serializeProgram(program: Program): string {
  return stringifyCanonical(programToJson(program));
}

// ---------------------------------------------------------------------------
// Deserialization (trust boundary)
// ---------------------------------------------------------------------------

/** Nesting limit for branches, so hostile input cannot overflow the call stack. */
const MAX_BRANCH_DEPTH = 64;

const CONTACT_KINDS: readonly ContactKind[] = ['XIC', 'XIO'];
const STATUS_BITS: readonly TimerStatusBit[] = ['EN', 'TT', 'DN'];
const COIL_OPS = ['OTE', 'OTL', 'OTU'] as const;

class CanonicalFormatError extends Error {
  constructor(path: string, problem: string) {
    super(`Malformed canonical Program at ${path}: ${problem}`);
    this.name = 'CanonicalFormatError';
  }
}

type UnknownRecord = { readonly [key: string]: unknown };

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Requires a plain object whose own keys are exactly `keys`. */
function expectObject(value: unknown, path: string, keys: readonly string[]): UnknownRecord {
  if (!isRecord(value)) {
    throw new CanonicalFormatError(path, 'expected an object');
  }
  const actual = Object.keys(value);
  for (const key of actual) {
    if (!keys.includes(key)) {
      throw new CanonicalFormatError(path, `unexpected key "${key}"`);
    }
  }
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw new CanonicalFormatError(path, `missing key "${key}"`);
    }
  }
  return value;
}

function expectArray(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new CanonicalFormatError(path, 'expected an array');
  }
  // Array.isArray narrows to any[]; re-type the elements as unknown.
  const items: readonly unknown[] = value;
  return items;
}

function expectString(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    throw new CanonicalFormatError(path, 'expected a string');
  }
  return value;
}

function expectFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CanonicalFormatError(path, 'expected a finite number');
  }
  return value;
}

function expectOneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  const text = expectString(value, path);
  const match = allowed.find((candidate) => candidate === text);
  if (match === undefined) {
    throw new CanonicalFormatError(path, `expected one of ${allowed.join(', ')}`);
  }
  return match;
}

function expectStringArray(value: unknown, path: string): readonly string[] {
  return expectArray(value, path).map((item, i) => expectString(item, `${path}[${i}]`));
}

function readRef(value: unknown, path: string): TagRef {
  if (!isRecord(value)) {
    throw new CanonicalFormatError(path, 'expected an object');
  }
  const sort = expectOneOf(value['sort'], `${path}.sort`, ['tag', 'timer'] as const);
  if (sort === 'tag') {
    const obj = expectObject(value, path, ['name', 'sort']);
    return { sort: 'tag', name: expectString(obj['name'], `${path}.name`) };
  }
  const obj = expectObject(value, path, ['name', 'sort', 'status']);
  return {
    sort: 'timer',
    name: expectString(obj['name'], `${path}.name`),
    status: expectOneOf(obj['status'], `${path}.status`, STATUS_BITS),
  };
}

function readContact(value: unknown, path: string): Contact {
  const obj = expectObject(value, path, ['kind', 'ref']);
  return {
    kind: expectOneOf(obj['kind'], `${path}.kind`, CONTACT_KINDS),
    ref: readRef(obj['ref'], `${path}.ref`),
  };
}

function readElement(value: unknown, path: string, depth: number): ContactElement {
  if (!isRecord(value)) {
    throw new CanonicalFormatError(path, 'expected an object');
  }
  const type = expectOneOf(value['type'], `${path}.type`, ['contact', 'branch'] as const);
  if (type === 'contact') {
    const obj = expectObject(value, path, ['contact', 'type']);
    return { type: 'contact', contact: readContact(obj['contact'], `${path}.contact`) };
  }
  if (depth >= MAX_BRANCH_DEPTH) {
    throw new CanonicalFormatError(path, `branch nesting exceeds ${MAX_BRANCH_DEPTH}`);
  }
  const obj = expectObject(value, path, ['branch', 'type']);
  return { type: 'branch', branch: readBranch(obj['branch'], `${path}.branch`, depth + 1) };
}

function readBranch(value: unknown, path: string, depth: number): Branch {
  const obj = expectObject(value, path, ['paths']);
  const paths = expectArray(obj['paths'], `${path}.paths`).map((p, i) =>
    readPath(p, `${path}.paths[${i}]`, depth),
  );
  return { paths };
}

function readPath(value: unknown, path: string, depth: number): SeriesPath {
  const obj = expectObject(value, path, ['elements']);
  const elements = expectArray(obj['elements'], `${path}.elements`).map((e, i) =>
    readElement(e, `${path}.elements[${i}]`, depth),
  );
  return { elements };
}

function readNetwork(value: unknown, path: string): ContactNetwork {
  const obj = expectObject(value, path, ['path']);
  return { path: readPath(obj['path'], `${path}.path`, 0) };
}

function readOutput(value: unknown, path: string): OutputInstruction {
  if (!isRecord(value)) {
    throw new CanonicalFormatError(path, 'expected an object');
  }
  const op = expectOneOf(value['op'], `${path}.op`, [...COIL_OPS, 'TON'] as const);
  if (op === 'TON') {
    const obj = expectObject(value, path, ['op', 'timer']);
    return { op: 'TON', timer: expectString(obj['timer'], `${path}.timer`) };
  }
  const obj = expectObject(value, path, ['op', 'target']);
  return { op, target: expectString(obj['target'], `${path}.target`) };
}

function readRung(value: unknown, path: string): Rung {
  const obj = expectObject(value, path, ['id', 'network', 'outputs']);
  return {
    id: expectString(obj['id'], `${path}.id`),
    network: readNetwork(obj['network'], `${path}.network`),
    outputs: expectArray(obj['outputs'], `${path}.outputs`).map((o, i) =>
      readOutput(o, `${path}.outputs[${i}]`),
    ),
  };
}

function readTimer(value: unknown, path: string): TimerDecl {
  const obj = expectObject(value, path, ['name', 'preset']);
  return {
    name: expectString(obj['name'], `${path}.name`),
    preset: expectFiniteNumber(obj['preset'], `${path}.preset`),
  };
}

/**
 * Reconstructs a Program from Canonical_Serializer output.
 * Throws on invalid JSON or any field with an unexpected shape, type, or extra key.
 * The result is not run through the Program_Validator.
 */
export function deserializeProgram(text: string): Program {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new CanonicalFormatError('$', `invalid JSON (${detail})`);
  }
  const obj = expectObject(parsed, '$', ['bits', 'inputs', 'rungs', 'timers']);
  return {
    inputs: expectStringArray(obj['inputs'], '$.inputs'),
    bits: expectStringArray(obj['bits'], '$.bits'),
    timers: expectArray(obj['timers'], '$.timers').map((t, i) => readTimer(t, `$.timers[${i}]`)),
    rungs: expectArray(obj['rungs'], '$.rungs').map((r, i) => readRung(r, `$.rungs[${i}]`)),
  };
}
