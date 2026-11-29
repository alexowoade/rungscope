/// <reference types="vite/client" />
/**
 * Purity and determinism guard for the verification core (Requirement 14.1-14.4,
 * .kiro/steering/plc-determinism.md).
 *
 * Scans every .ts file under src/plc/, src/verifier/, and src/presets/ for
 * DOM/Node-only APIs, network calls, `any` types, and wall-clock or random
 * sources. Comments are stripped before matching, and identifier rules run on
 * code with string-literal contents blanked, so doc comments and error
 * messages cannot cause false positives. Import rules run on the specifiers.
 *
 * Sources are loaded with Vite's `import.meta.glob` so the test needs no Node
 * built-ins and picks up new files automatically.
 */
import { describe, expect, it } from 'vitest';

// ---------------------------------------------------------------------------
// Source loading
// ---------------------------------------------------------------------------

const rawSources: Record<string, string> = import.meta.glob(
  ['../src/plc/**/*.ts', '../src/verifier/**/*.ts', '../src/presets/**/*.ts'],
  { query: '?raw', import: 'default', eager: true },
);

/** Map of workspace-relative path (e.g. `src/plc/scan.ts`) to file text. */
const SOURCES: ReadonlyMap<string, string> = new Map(
  Object.entries(rawSources)
    .map(([key, text]): [string, string] => [key.replace(/^\.\.\//, ''), text])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
);

// ---------------------------------------------------------------------------
// Lexer: strip comments, optionally blank string contents
// ---------------------------------------------------------------------------

interface LexedSource {
  /** Code with comments replaced by spaces; string literals intact. */
  readonly code: string;
  /** Code with comments and string-literal contents replaced by spaces. */
  readonly codeNoStrings: string;
}

/**
 * Minimal TypeScript lexer that handles line/block comments, quoted strings,
 * and template literals with nested `${...}` expressions. Newlines are kept so
 * line numbers stay accurate. Regex literals are not recognized; the scanned
 * sources contain none.
 */
function lexSource(src: string): LexedSource {
  let code = '';
  let bare = '';
  const blank = (ch: string): string => (ch === '\n' ? '\n' : ' ');
  // Brace depth at which each open `${` expression returns to its template.
  const templateBraceStack: number[] = [];
  let braceDepth = 0;
  let i = 0;

  const readTemplateBody = (): void => {
    // Called just after an opening backtick or the closing `}` of `${...}`.
    while (i < src.length) {
      const ch = src[i] as string;
      if (ch === '\\') {
        const pair = src.slice(i, i + 2);
        code += pair;
        bare += [...pair].map(blank).join('');
        i += 2;
        continue;
      }
      if (ch === '`') {
        code += ch;
        bare += ch;
        i += 1;
        return;
      }
      if (ch === '$' && src[i + 1] === '{') {
        code += '${';
        bare += '${';
        i += 2;
        templateBraceStack.push(braceDepth);
        braceDepth += 1;
        return;
      }
      code += ch;
      bare += blank(ch);
      i += 1;
    }
  };

  while (i < src.length) {
    const ch = src[i] as string;
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') {
        code += ' ';
        bare += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      const filler = [...src.slice(i, stop)].map(blank).join('');
      code += filler;
      bare += filler;
      i = stop;
      continue;
    }
    if (ch === "'" || ch === '"') {
      code += ch;
      bare += ch;
      i += 1;
      while (i < src.length && src[i] !== ch && src[i] !== '\n') {
        const step = src[i] === '\\' ? 2 : 1;
        const piece = src.slice(i, i + step);
        code += piece;
        bare += [...piece].map(blank).join('');
        i += step;
      }
      if (i < src.length) {
        code += src[i];
        bare += src[i];
        i += 1;
      }
      continue;
    }
    if (ch === '`') {
      code += ch;
      bare += ch;
      i += 1;
      readTemplateBody();
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      braceDepth -= 1;
      const top = templateBraceStack[templateBraceStack.length - 1];
      if (top !== undefined && braceDepth === top) {
        templateBraceStack.pop();
        code += ch;
        bare += ch;
        i += 1;
        readTemplateBody();
        continue;
      }
    }
    code += ch;
    bare += ch;
    i += 1;
  }
  return { code, codeNoStrings: bare };
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

type RuleCategory = 'dom' | 'node' | 'network' | 'any' | 'nondeterminism' | 'import';

interface PatternRule {
  readonly id: string;
  readonly category: RuleCategory;
  readonly pattern: RegExp;
  /**
   * When true, a match is ignored if the file declares that identifier itself
   * (e.g. a local `interface Node`), since it then shadows the global.
   */
  readonly skipLocalDeclarations?: boolean;
}

/** Names declared at any level in the file (types, classes, functions, variables). */
function localDeclarations(codeNoStrings: string): ReadonlySet<string> {
  const names = new Set<string>();
  const re = /\b(?:interface|type|class|enum|function|const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  for (const m of codeNoStrings.matchAll(re)) names.add(m[1] ?? '');
  return names;
}

/** Whole-identifier match: not preceded or followed by an identifier character. */
const word = (names: readonly string[]): RegExp =>
  new RegExp(`(?<![\\w$])(?:${names.join('|')})(?![\\w$])`, 'g');

/** Rules matched against comment-free, string-blanked code. */
const CODE_RULES: readonly PatternRule[] = [
  {
    id: 'dom-global',
    category: 'dom',
    pattern: word([
      'window', 'document', 'navigator', 'self', 'location', 'history',
      'localStorage', 'sessionStorage', 'indexedDB',
      'HTMLElement', 'HTMLCanvasElement', 'Element', 'Node', 'Event', 'EventTarget',
      'CanvasRenderingContext2D', 'OffscreenCanvas', 'ImageData', 'Image', 'DOMParser',
      'requestAnimationFrame', 'cancelAnimationFrame', 'TextEncoder', 'TextDecoder',
      'alert', 'Blob', 'FileReader', 'URL', 'Worker',
    ]),
    skipLocalDeclarations: true,
  },
  {
    id: 'node-global',
    category: 'node',
    pattern: word(['process', 'require', 'Buffer', '__dirname', '__filename', 'global', 'setImmediate', 'module']),
    skipLocalDeclarations: true,
  },
  {
    id: 'network',
    category: 'network',
    pattern: word(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', 'importScripts', 'RTCPeerConnection']),
  },
  { id: 'math-random', category: 'nondeterminism', pattern: /\bMath\s*\.\s*random\b/g },
  { id: 'date', category: 'nondeterminism', pattern: word(['Date']) },
  { id: 'performance', category: 'nondeterminism', pattern: word(['performance']) },
  { id: 'crypto-random', category: 'nondeterminism', pattern: word(['crypto', 'getRandomValues', 'randomUUID']) },
  { id: 'any-annotation', category: 'any', pattern: /:\s*any(?![\w$])/g },
  { id: 'any-assertion', category: 'any', pattern: /\bas\s+any(?![\w$])/g },
  { id: 'any-generic', category: 'any', pattern: /[<,|&]\s*any\s*(?=[>,|&[\]])/g },
  { id: 'any-array', category: 'any', pattern: /(?<![\w$])any\s*\[\s*\]/g },
];

/** Rules matched against raw text, because these directives live in comments. */
const DIRECTIVE_RULES: readonly PatternRule[] = [
  {
    id: 'reference-dom-or-node',
    category: 'dom',
    pattern: /\/\/\/\s*<reference\s+(?:lib|types)\s*=\s*["'](?:dom[\w.]*|node|webworker)["']/gi,
  },
  { id: 'ts-ignore', category: 'any', pattern: /@ts-(?:ignore|nocheck)\b/g },
];

/**
 * The single allowed wall-clock boundary. Only the `performance` rule is
 * waived, and only in this file; every other rule still applies to it.
 */
const ALLOWANCES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['src/verifier/clock.ts', new Set(['performance'])],
]);

const NODE_BUILTINS: ReadonlySet<string> = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'crypto', 'dgram', 'dns', 'events', 'fs',
  'http', 'http2', 'https', 'net', 'os', 'path', 'perf_hooks', 'process',
  'readline', 'stream', 'timers', 'tls', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib',
]);

const ALLOWED_DIRS = ['src/plc/', 'src/verifier/', 'src/presets/'] as const;

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly category: RuleCategory;
  readonly match: string;
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let k = 0; k < index; k += 1) if (text[k] === '\n') line += 1;
  return line;
}

/** Resolve a relative specifier against the importing file, POSIX style. */
function resolveRelative(fromFile: string, spec: string): string {
  const parts = fromFile.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

function checkImport(file: string, spec: string): string | undefined {
  if (spec.startsWith('node:')) return 'node-import';
  if (spec.startsWith('.') || spec.startsWith('/')) {
    const target = resolveRelative(file, spec);
    if (target.startsWith('src/crt') || /^src\/main(?:\.ts)?$/.test(target)) return 'ui-import';
    if (!ALLOWED_DIRS.some((d) => target.startsWith(d))) return 'out-of-core-import';
    return undefined;
  }
  if (NODE_BUILTINS.has(spec) || NODE_BUILTINS.has(spec.split('/')[0] ?? '')) return 'node-import';
  // Bare packages: only fast-check, and only in the verifier (the fuzzer).
  if (spec === 'fast-check' && file.startsWith('src/verifier/')) return undefined;
  return 'package-import';
}

const IMPORT_PATTERN =
  /(?:\bimport\s+(?:type\s+)?(?:[^'"`;]*?\s+from\s+)?|\bexport\s+(?:type\s+)?[^'"`;]*?\s+from\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)(['"])([^'"]*)\1/g;

function importSpecifiers(code: string): readonly { readonly spec: string; readonly index: number }[] {
  return [...code.matchAll(IMPORT_PATTERN)].map((m) => ({ spec: m[2] ?? '', index: m.index }));
}

/** Return every purity violation in one source file. */
function findViolations(file: string, src: string): readonly Violation[] {
  const out: Violation[] = [];
  const allowed = ALLOWANCES.get(file) ?? new Set<string>();
  const { code, codeNoStrings } = lexSource(src);
  const declared = localDeclarations(codeNoStrings);

  for (const rule of DIRECTIVE_RULES) {
    for (const m of src.matchAll(rule.pattern)) {
      out.push({ file, line: lineOf(src, m.index), rule: rule.id, category: rule.category, match: m[0] });
    }
  }
  for (const rule of CODE_RULES) {
    if (allowed.has(rule.id)) continue;
    for (const m of codeNoStrings.matchAll(rule.pattern)) {
      if (rule.skipLocalDeclarations === true && declared.has(m[0])) continue;
      out.push({ file, line: lineOf(codeNoStrings, m.index), rule: rule.id, category: rule.category, match: m[0] });
    }
  }
  for (const { spec, index } of importSpecifiers(code)) {
    const rule = checkImport(file, spec);
    if (rule !== undefined) {
      out.push({ file, line: lineOf(code, index), rule, category: 'import', match: spec });
    }
  }
  return out;
}

function format(vs: readonly Violation[]): string {
  return vs.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.match}`).join('\n');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('purity: src/plc, src/verifier, src/presets', () => {
  it('loads every core source file, including implementation helpers', () => {
    const files = [...SOURCES.keys()];
    for (const f of files) expect(ALLOWED_DIRS.some((d) => f.startsWith(d))).toBe(true);
    for (const expected of [
      'src/plc/batch.ts', 'src/plc/scan.ts', 'src/plc/kernel.ts',
      'src/verifier/clock.ts', 'src/verifier/fuzz.ts', 'src/presets/registry.ts',
    ]) {
      expect(files).toContain(expected);
    }
  });

  it('every allowance names an existing file', () => {
    for (const file of ALLOWANCES.keys()) expect(SOURCES.has(file)).toBe(true);
  });

  it('contains no DOM/Node APIs, network calls, any types, or nondeterministic sources (Req 14.1-14.4)', () => {
    const violations = [...SOURCES].flatMap(([file, src]) => findViolations(file, src));
    expect(format(violations)).toBe('');
  });

  it('keeps the wall clock out of src/plc (scan-cycle evaluator and kernel)', () => {
    const offenders = [...SOURCES]
      .filter(([file]) => file.startsWith('src/plc/'))
      .filter(([file, src]) =>
        importSpecifiers(lexSource(src).code).some(
          ({ spec }) => resolveRelative(file, spec).replace(/\.ts$/, '') === 'src/verifier/clock',
        ),
      )
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });
});

describe('purity matcher self-check', () => {
  const rulesHit = (file: string, src: string): readonly string[] =>
    findViolations(file, src).map((v) => v.rule);
  const f = 'src/plc/fake.ts';

  it('flags synthetic violations', () => {
    const cases: readonly (readonly [string, string])[] = [
      ['const w = window.innerWidth;', 'dom-global'],
      ['document.body;', 'dom-global'],
      ['const n: Node | null = null;', 'dom-global'],
      ['const e = new TextEncoder();', 'dom-global'],
      ['const c: CanvasRenderingContext2D | null = null;', 'dom-global'],
      ['void fetch(u);', 'network'],
      ['new XMLHttpRequest();', 'network'],
      ['const r = Math.random();', 'math-random'],
      ['const r = Math . random ();', 'math-random'],
      ['const t = Date.now();', 'date'],
      ['const d = new Date();', 'date'],
      ['const t = `${Date.now()}`;', 'date'],
      ['const p = performance.now();', 'performance'],
      ['const p = globalThis.performance;', 'performance'],
      ['const x = process.env;', 'node-global'],
      ['let x: any = 1;', 'any-annotation'],
      ['const y = x as any;', 'any-assertion'],
      ['const m: Map<string, any> = new Map();', 'any-generic'],
      ['type T = any[];', 'any-array'],
      ["import { readFileSync } from 'node:fs';", 'node-import'],
      ["import * as fs from 'fs';", 'node-import'],
      ["import { draw } from '../crt/scope';", 'ui-import'],
      ["export { x } from '../main';", 'ui-import'],
      ["const m = await import('../crt/scope');", 'ui-import'],
      ["import fc from 'fast-check';", 'package-import'],
      ['/// <reference lib="dom" />', 'reference-dom-or-node'],
    ];
    for (const [src, rule] of cases) expect(rulesHit(f, src), src).toContain(rule);
  });

  it('narrows the clock.ts allowance to the performance rule only', () => {
    expect(rulesHit('src/verifier/clock.ts', 'const p = globalThis.performance;')).toEqual([]);
    expect(rulesHit('src/verifier/clock.ts', 'const t = Date.now();')).toContain('date');
    expect(rulesHit('src/verifier/clock.ts', 'const r = Math.random();')).toContain('math-random');
    expect(rulesHit('src/verifier/bfs.ts', 'const p = performance.now();')).toContain('performance');
  });

  it('ignores comments, string contents, and identifiers that only contain a forbidden word', () => {
    const clean: readonly (readonly [string, string])[] = [
      [f, '// uses window and Date.now() and Math.random\nconst a = 1;'],
      [f, '/** reads `performance.now()` with type: any */\nconst a = 1;'],
      [f, "throw new Error('document has window: any');"],
      [f, 'const s = `fetch the Date for ${name} now`;'],
      [f, 'let any = false; any = true; const windowed = 1; const updatedAt = 2;'],
      [f, 'const u = "http://x"; const v = 1;'],
      [f, 'interface Node { readonly off: number }\nconst n: Node = { off: 0 };'],
      [f, "import { stepScanCycle } from '../plc/scan';"],
      ['src/verifier/fuzz.ts', "import fc from 'fast-check';"],
    ];
    for (const [file, src] of clean) expect(rulesHit(file, src), src).toEqual([]);
  });
});
