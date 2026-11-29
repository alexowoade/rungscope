/**
 * IEC 61131-3 Instruction List codec: `serializeCircuitToIl` and `parseIlToCircuit`.
 *
 * A Circuit is a Program plus its Invariant. The text form is self-contained: declaration
 * headers, one `RUNG <id>` block per rung, and one `INVARIANT` line. The serializer is total
 * and deterministic; the parser never throws and never returns a partial Circuit.
 *
 * Network encoding (every AST shape has exactly one spelling, so parse(serialize(c)) equals c):
 * - A series path is a list of items. The first contact is `LD`/`LDN`, later contacts are
 *   `AND`/`ANDN`. A branch is always wrapped as `AND(` ... `)`, even with a single path.
 * - A branch body is its first path, then one `OR`/`ORN <ref>` (path of one plain contact),
 *   `OR TRUE` (empty path), or `OR(` <path> `)` per further path.
 * - An empty series path is `LD TRUE`. A zero-path branch is `AND(` `LD FALSE` `)`.
 *   `TRUE` and `FALSE` are reserved words and cannot be tag or rung names.
 * - Outputs follow the network: `ST` (OTE), `S` (OTL), `R` (OTU), `TON <timer>`.
 *
 * Pure TypeScript, no DOM, no clocks, no randomness.
 *
 * Requirements: 3.1-3.11, 10.2
 */

import type {
  ContactElement,
  OutputInstruction,
  Program,
  Rung,
  SeriesPath,
  TagRef,
  TimerDecl,
  TimerStatusBit,
} from './types';
import { validateProgram } from './validate';
import {
  formatTagRef,
  renderInvariant,
  validateInvariant,
  type Invariant,
} from '../verifier/invariant';


export interface IlError {
  /** 1-based source line. */
  readonly line: number;
  /** Names the offending token, or `<CODE>: <validator message>`. */
  readonly message: string;
}

export type IlResult =
  | { readonly ok: true; readonly program: Program; readonly invariant: Invariant }
  | { readonly ok: false; readonly errors: readonly IlError[] };

// ---------------------------------------------------------------------------
// Serializer
// ---------------------------------------------------------------------------

const INDENT = '  ';

function emitSeries(path: SeriesPath, depth: number, out: string[]): void {
  const pad = INDENT.repeat(depth);
  if (path.elements.length === 0) {
    out.push(`${pad}LD TRUE`);
    return;
  }
  path.elements.forEach((element, index) => {
    if (element.type === 'contact') {
      const { kind, ref } = element.contact;
      const mnemonic = index === 0 ? (kind === 'XIC' ? 'LD' : 'LDN') : kind === 'XIC' ? 'AND' : 'ANDN';
      out.push(`${pad}${mnemonic} ${formatTagRef(ref)}`);
    } else {
      out.push(`${pad}AND(`);
      emitBranchBody(element.branch.paths, depth + 1, out);
      out.push(`${pad})`);
    }
  });
}

function emitBranchBody(paths: readonly SeriesPath[], depth: number, out: string[]): void {
  const pad = INDENT.repeat(depth);
  const [first, ...rest] = paths;
  if (first === undefined) {
    out.push(`${pad}LD FALSE`);
    return;
  }
  emitSeries(first, depth, out);
  for (const path of rest) {
    const only = path.elements.length === 1 ? path.elements[0] : undefined;
    if (path.elements.length === 0) {
      out.push(`${pad}OR TRUE`);
    } else if (only !== undefined && only.type === 'contact') {
      out.push(`${pad}${only.contact.kind === 'XIC' ? 'OR' : 'ORN'} ${formatTagRef(only.contact.ref)}`);
    } else {
      out.push(`${pad}OR(`);
      emitSeries(path, depth + 1, out);
      out.push(`${pad})`);
    }
  }
}

function emitOutput(output: OutputInstruction): string {
  switch (output.op) {
    case 'OTE':
      return `${INDENT}ST ${output.target}`;
    case 'OTL':
      return `${INDENT}S ${output.target}`;
    case 'OTU':
      return `${INDENT}R ${output.target}`;
    case 'TON':
      return `${INDENT}TON ${output.timer}`;
  }
}

/** Serializes a Circuit to IL text. Deterministic; never fails (Req 3.1, 3.2, 3.6, 3.7). */
export function serializeCircuitToIl(program: Program, invariant: Invariant): string {
  const out: string[] = [];
  if (program.inputs.length > 0) out.push(`INPUTS ${program.inputs.join(', ')}`);
  if (program.bits.length > 0) out.push(`BITS ${program.bits.join(', ')}`);
  if (program.timers.length > 0) {
    out.push(`TIMERS ${program.timers.map((t) => `${t.name}=${String(t.preset)}`).join(', ')}`);
  }
  for (const rung of program.rungs) {
    out.push(`RUNG ${rung.id}`);
    emitSeries(rung.network.path, 1, out);
    for (const output of rung.outputs) out.push(emitOutput(output));
  }
  out.push(`INVARIANT ${renderInvariant(invariant)}`);
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Parser: lexing
// ---------------------------------------------------------------------------

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TIMER_REF = /^([A-Za-z_][A-Za-z0-9_]*)\.(EN|TT|DN)$/;
const PRESET = /^[+-]?\d+(?:\.\d+)?$/;
const MNEMONIC = /^(\)|[A-Za-z]+\(?)(?:\s+(.*))?$/;

const KNOWN_MNEMONICS: ReadonlySet<string> = new Set([
  'INPUTS', 'BITS', 'TIMERS', 'RUNG', 'INVARIANT',
  'LD', 'LDN', 'AND', 'ANDN', 'OR', 'ORN', 'AND(', 'OR(', ')',
  'ST', 'S', 'R', 'TON',
]);

interface Tok {
  readonly line: number;
  readonly mn: string;
  readonly arg: string;
}

class Errors {
  readonly list: IlError[] = [];
  add(line: number, message: string): void {
    this.list.push({ line, message });
  }
}

function lex(text: string, errors: Errors): { toks: Tok[]; lineCount: number } {
  const toks: Tok[] = [];
  const lines = text.split(/\r\n|\r|\n/);
  lines.forEach((raw, i) => {
    const line = i + 1;
    const trimmed = raw.trim();
    if (trimmed === '') return;
    const m = MNEMONIC.exec(trimmed);
    const mn = m === null ? (trimmed.split(/\s+/)[0] ?? trimmed) : (m[1] ?? '').toUpperCase();
    if (m === null || !KNOWN_MNEMONICS.has(mn)) {
      errors.add(line, `Unknown instruction "${m === null ? mn : (m[1] ?? mn)}".`);
      return;
    }
    toks.push({ line, mn, arg: (m[2] ?? '').trim() });
  });
  return { toks, lineCount: lines.length };
}

// ---------------------------------------------------------------------------
// Parser: operands and invariants
// ---------------------------------------------------------------------------

function parseRef(tok: Tok, errors: Errors): TagRef | undefined {
  const arg = tok.arg;
  if (arg === 'TRUE' || arg === 'FALSE') {
    errors.add(tok.line, `RESERVED_NAME: "${arg}" cannot be used as a tag in ${tok.mn}.`);
    return undefined;
  }
  const timer = TIMER_REF.exec(arg);
  if (timer !== null) {
    return {
      sort: 'timer',
      name: timer[1] ?? '',
      status: (timer[2] ?? 'EN') as TimerStatusBit,
    };
  }
  if (IDENT.test(arg)) return { sort: 'tag', name: arg };
  errors.add(
    tok.line,
    arg === '' ? `${tok.mn} is missing its operand.` : `Malformed operand "${arg}" for ${tok.mn}.`,
  );
  return undefined;
}

function parseName(tok: Tok, what: string, errors: Errors): string | undefined {
  if (tok.arg === 'TRUE' || tok.arg === 'FALSE') {
    errors.add(tok.line, `RESERVED_NAME: "${tok.arg}" cannot be used as ${what}.`);
    return undefined;
  }
  if (!IDENT.test(tok.arg)) {
    errors.add(
      tok.line,
      tok.arg === '' ? `${tok.mn} is missing ${what}.` : `Malformed ${what} "${tok.arg}".`,
    );
    return undefined;
  }
  return tok.arg;
}

function parseNameList(tok: Tok, errors: Errors): string[] | undefined {
  if (tok.arg === '') {
    errors.add(tok.line, `${tok.mn} declaration lists no names.`);
    return undefined;
  }
  const names: string[] = [];
  let ok = true;
  for (const part of tok.arg.split(',')) {
    const name = part.trim();
    if (name === 'TRUE' || name === 'FALSE') {
      errors.add(tok.line, `RESERVED_NAME: "${name}" cannot be declared in ${tok.mn}.`);
      ok = false;
    } else if (!IDENT.test(name)) {
      errors.add(tok.line, `Malformed name "${name}" in ${tok.mn} declaration.`);
      ok = false;
    } else {
      names.push(name);
    }
  }
  return ok ? names : undefined;
}

function parseTimerList(tok: Tok, errors: Errors): TimerDecl[] | undefined {
  if (tok.arg === '') {
    errors.add(tok.line, 'TIMERS declaration lists no timers.');
    return undefined;
  }
  const timers: TimerDecl[] = [];
  let ok = true;
  for (const part of tok.arg.split(',')) {
    const item = part.trim();
    const eq = item.indexOf('=');
    const name = (eq < 0 ? item : item.slice(0, eq)).trim();
    const preset = eq < 0 ? '' : item.slice(eq + 1).trim();
    if (name === 'TRUE' || name === 'FALSE') {
      errors.add(tok.line, `RESERVED_NAME: "${name}" cannot be declared in TIMERS.`);
      ok = false;
    } else if (!IDENT.test(name) || !PRESET.test(preset)) {
      errors.add(tok.line, `Malformed timer declaration "${item}"; expected Name=preset.`);
      ok = false;
    } else {
      timers.push({ name, preset: Number(preset) });
    }
  }
  return ok ? timers : undefined;
}

const INVARIANT_OPERATORS: ReadonlySet<string> = new Set(['AND', 'OR', 'MUTEX', 'NOT', 'IMPLIES']);

/** Recursive-descent reader for exactly the `renderInvariant` prefix-call grammar. */
function parseInvariantText(tok: Tok, errors: Errors): Invariant | undefined {
  const src = tok.arg;
  let pos = 0;
  let failed = false;
  const fail = (message: string): undefined => {
    if (!failed) errors.add(tok.line, message);
    failed = true;
    return undefined;
  };
  const skipSpace = (): void => {
    while (pos < src.length && src[pos] === ' ') pos += 1;
  };
  const readWord = (): string => {
    const start = pos;
    while (pos < src.length && /[A-Za-z0-9_.]/.test(src[pos] ?? '')) pos += 1;
    return src.slice(start, pos);
  };

  const parseExpr = (): Invariant | undefined => {
    skipSpace();
    const word = readWord();
    if (word === '') return fail(`Invariant: unexpected "${src[pos] ?? 'end of line'}" at column ${String(pos + 1)}.`);
    if (src[pos] === '(' && INVARIANT_OPERATORS.has(word)) {
      pos += 1;
      const args: Invariant[] = [];
      skipSpace();
      if (src[pos] !== ')') {
        for (;;) {
          const arg = parseExpr();
          if (arg === undefined) return undefined;
          args.push(arg);
          skipSpace();
          if (src[pos] === ',') {
            pos += 1;
            continue;
          }
          break;
        }
      }
      skipSpace();
      if (src[pos] !== ')') return fail(`Invariant: expected ")" to close ${word}( at column ${String(pos + 1)}.`);
      pos += 1;
      if (word === 'NOT') {
        const [operand] = args;
        if (args.length !== 1 || operand === undefined) return fail('Invariant: NOT takes exactly one operand.');
        return { node: 'not', operand };
      }
      if (word === 'IMPLIES') {
        const [left, right] = args;
        if (args.length !== 2 || left === undefined || right === undefined) {
          return fail('Invariant: IMPLIES takes exactly two operands.');
        }
        return { node: 'implies', left, right };
      }
      const node = word === 'AND' ? 'and' : word === 'OR' ? 'or' : 'mutex';
      return { node, operands: args };
    }
    const timer = TIMER_REF.exec(word);
    if (timer !== null) {
      return { node: 'ref', ref: { sort: 'timer', name: timer[1] ?? '', status: (timer[2] ?? 'EN') as TimerStatusBit } };
    }
    if (!IDENT.test(word)) return fail(`Invariant: malformed tag "${word}".`);
    return { node: 'ref', ref: { sort: 'tag', name: word } };
  };

  const result = parseExpr();
  if (result === undefined) return undefined;
  skipSpace();
  if (pos < src.length) return fail(`Invariant: unexpected "${src.slice(pos)}" after expression.`);
  return result;
}

// ---------------------------------------------------------------------------
// Parser: networks
// ---------------------------------------------------------------------------

/** Cursor over the instruction tokens of one rung block. */
class Cursor {
  private i = 0;
  constructor(
    readonly toks: readonly Tok[],
    /** Line reported when a rung block has no instruction to point at. */
    readonly endLine: number,
  ) {}
  peek(): Tok | undefined {
    return this.toks[this.i];
  }
  next(): Tok | undefined {
    const t = this.toks[this.i];
    if (t !== undefined) this.i += 1;
    return t;
  }
}

function noArg(tok: Tok, errors: Errors): void {
  if (tok.arg !== '') errors.add(tok.line, `Unexpected text "${tok.arg}" after ${tok.mn}.`);
}

function contactElement(kind: 'XIC' | 'XIO', ref: TagRef): ContactElement {
  return { type: 'contact', contact: { kind, ref } };
}

/** Parses items until a token that cannot continue a series. */
function parseSeries(cur: Cursor, errors: Errors): SeriesPath {
  const elements: ContactElement[] = [];
  let empty = false;
  let first = true;
  for (;;) {
    const tok = cur.peek();
    if (tok === undefined) break;
    const isLoad = tok.mn === 'LD' || tok.mn === 'LDN';
    const isAnd = tok.mn === 'AND' || tok.mn === 'ANDN';
    if (!isLoad && !isAnd && tok.mn !== 'AND(') break;
    if (tok.mn === 'LD' && tok.arg === 'FALSE' && first) break; // handled by the branch body
    cur.next();
    if (empty) errors.add(tok.line, `${tok.mn} cannot follow "LD TRUE", which is a complete empty path.`);
    if (isLoad && !first) errors.add(tok.line, `${tok.mn} is only valid at the start of a series; use AND/ANDN here.`);
    if (isAnd && first) errors.add(tok.line, `${tok.mn} needs a preceding LD/LDN or AND( in this series.`);
    if (tok.mn === 'AND(') {
      noArg(tok, errors);
      elements.push({ type: 'branch', branch: { paths: parseBranchBody(cur, tok, errors) } });
    } else if (tok.mn === 'LD' && tok.arg === 'TRUE') {
      if (!first) errors.add(tok.line, 'LD TRUE is only valid as the first instruction of a series.');
      empty = true;
    } else {
      const ref = parseRef(tok, errors);
      if (ref !== undefined) elements.push(contactElement(tok.mn.endsWith('N') ? 'XIO' : 'XIC', ref));
    }
    first = false;
  }
  // Skipped when earlier errors exist: a dropped unknown instruction would otherwise cascade.
  if (first && errors.list.length === 0) {
    const next = cur.peek();
    errors.add(next?.line ?? cur.endLine, 'Expected LD, LDN or AND( to start a series.');
  }
  return { elements };
}

/** Parses a branch body after its `AND(` and consumes the closing `)`. */
function parseBranchBody(cur: Cursor, open: Tok, errors: Errors): SeriesPath[] {
  const paths: SeriesPath[] = [];
  const head = cur.peek();
  if (head !== undefined && head.mn === 'LD' && head.arg === 'FALSE') {
    cur.next();
  } else {
    paths.push(parseSeries(cur, errors));
    for (;;) {
      const tok = cur.peek();
      if (tok === undefined) break;
      if (tok.mn === 'OR' || tok.mn === 'ORN') {
        cur.next();
        if (tok.arg === 'TRUE') {
          if (tok.mn === 'ORN') errors.add(tok.line, 'ORN TRUE is not valid; use OR TRUE for an empty path.');
          paths.push({ elements: [] });
        } else {
          const ref = parseRef(tok, errors);
          paths.push({ elements: ref === undefined ? [] : [contactElement(tok.mn === 'OR' ? 'XIC' : 'XIO', ref)] });
        }
      } else if (tok.mn === 'OR(') {
        cur.next();
        noArg(tok, errors);
        paths.push(parseSeries(cur, errors));
        const close = cur.peek();
        if (close !== undefined && close.mn === ')') {
          cur.next();
          noArg(close, errors);
        } else {
          errors.add(tok.line, 'Unbalanced "OR(": missing closing ")".');
        }
      } else {
        break;
      }
    }
  }
  const close = cur.peek();
  if (close !== undefined && close.mn === ')') {
    cur.next();
    noArg(close, errors);
  } else {
    errors.add(open.line, 'Unbalanced "AND(": missing closing ")".');
  }
  return paths;
}

function parseRungBody(id: string, headLine: number, toks: readonly Tok[], errors: Errors): Rung {
  const cur = new Cursor(toks, headLine);
  const path = parseSeries(cur, errors);
  const outputs: OutputInstruction[] = [];
  for (let tok = cur.next(); tok !== undefined; tok = cur.next()) {
    if (tok.mn === 'ST' || tok.mn === 'S' || tok.mn === 'R') {
      const target = parseName(tok, 'a target tag', errors);
      if (target !== undefined) {
        outputs.push({ op: tok.mn === 'ST' ? 'OTE' : tok.mn === 'S' ? 'OTL' : 'OTU', target });
      }
    } else if (tok.mn === 'TON') {
      const timer = parseName(tok, 'a timer name', errors);
      if (timer !== undefined) outputs.push({ op: 'TON', timer });
    } else if (tok.mn === ')') {
      errors.add(tok.line, 'Unbalanced ")": no matching "AND(" or "OR(".');
    } else if (tok.mn === 'OR' || tok.mn === 'ORN' || tok.mn === 'OR(') {
      errors.add(tok.line, `${tok.mn} is only valid inside an "AND(" ... ")" block.`);
    } else {
      errors.add(tok.line, `${tok.mn} is not allowed after the outputs of RUNG "${id}" (line ${String(headLine)}).`);
    }
  }
  return { id, network: { path }, outputs };
}

// ---------------------------------------------------------------------------
// Parser: top level
// ---------------------------------------------------------------------------

interface RungBlock {
  readonly id: string;
  readonly line: number;
  readonly toks: Tok[];
}

/** Parses IL text. Trust boundary: validates before returning `ok: true` (Req 3.8-3.10). */
export function parseIlToCircuit(text: string): IlResult {
  const errors = new Errors();
  const { toks, lineCount } = lex(text, errors);

  let inputs: readonly string[] = [];
  let bits: readonly string[] = [];
  let timers: readonly TimerDecl[] = [];
  const seenDecl = new Set<string>();
  const blocks: RungBlock[] = [];
  let current: RungBlock | undefined;
  let invariantTok: Tok | undefined;

  for (const tok of toks) {
    switch (tok.mn) {
      case 'INPUTS':
      case 'BITS':
      case 'TIMERS': {
        current = undefined;
        if (blocks.length > 0) {
          errors.add(tok.line, `${tok.mn} declaration must come before the first RUNG.`);
        } else if (seenDecl.has(tok.mn)) {
          errors.add(tok.line, `Duplicate ${tok.mn} declaration.`);
        }
        seenDecl.add(tok.mn);
        if (tok.mn === 'TIMERS') {
          timers = parseTimerList(tok, errors) ?? timers;
        } else {
          const names = parseNameList(tok, errors);
          if (names !== undefined) {
            if (tok.mn === 'INPUTS') inputs = names;
            else bits = names;
          }
        }
        break;
      }
      case 'RUNG': {
        const id = parseName(tok, 'a rung id', errors);
        current = { id: id ?? '', line: tok.line, toks: [] };
        blocks.push(current);
        break;
      }
      case 'INVARIANT': {
        current = undefined;
        if (invariantTok !== undefined) errors.add(tok.line, 'Duplicate INVARIANT line.');
        else invariantTok = tok;
        break;
      }
      default: {
        if (current === undefined) errors.add(tok.line, `${tok.mn} appears outside a RUNG block.`);
        else current.toks.push(tok);
      }
    }
  }

  const rungs: Rung[] = blocks.map((b) => parseRungBody(b.id, b.line, b.toks, errors));
  const invariant = invariantTok === undefined ? undefined : parseInvariantText(invariantTok, errors);
  if (invariantTok === undefined) errors.add(Math.max(1, lineCount), 'Missing INVARIANT line.');

  if (errors.list.length === 0 && invariant !== undefined) {
    const program: Program = { inputs, bits, timers, rungs };
    const rungLine = new Map<string, number>();
    for (const b of blocks) rungLine.set(b.id, b.line);
    const programCheck = validateProgram(program);
    if (!programCheck.valid) {
      for (const e of programCheck.errors) {
        const line = e.rungId === undefined ? 1 : (rungLine.get(e.rungId) ?? 1);
        errors.add(line, `${e.code}: ${e.message}`);
      }
    }
    const invariantCheck = validateInvariant(program, invariant);
    if (!invariantCheck.valid) {
      for (const e of invariantCheck.errors) {
        errors.add(invariantTok?.line ?? 1, `${e.code}: ${e.message}`);
      }
    }
    if (errors.list.length === 0) return { ok: true, program, invariant };
  }

  const sorted = errors.list
    .map((error, order) => ({ error, order }))
    .sort((a, b) => a.error.line - b.error.line || a.order - b.order)
    .map((entry) => entry.error);
  return { ok: false, errors: sorted };
}
