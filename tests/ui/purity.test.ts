/// <reference types="vite/client" />
/**
 * Static purity, determinism, and engine-boundary guard for the instrument UI
 * (Requirements 11.9, 14.2, 14.11, 18.2-18.6, 19.10). It extends the lexing
 * technique of `tests/purity.test.ts`, which keeps guarding `src/plc/`,
 * `src/verifier/`, and `src/presets/` and is left unmodified (Requirement 18.8).
 *
 * Scope: `src/main.ts`, `src/ui/`, `src/crt/`, and `src/workers/`.
 *
 * - Pure modules (the Requirement 18.3 list plus `canvasSizing` and `palette`)
 *   use no DOM/Worker/Audio identifier, no wall clock, no timer, and no random
 *   source, and import only the Engine_API or other pure modules.
 * - Every UI file reaches the engine only through the three index modules.
 * - `fuzzProgram` appears only in `src/workers/fuzzWorker.ts`.
 * - No `Math.random`/`Date.now`, no network API, no `any`, and no `@ts-ignore`
 *   or `@ts-nocheck` anywhere in the scope.
 * - `src/ui/session.ts` never imports `../plc/scan`.
 *
 * Comments are stripped before matching, and identifier rules run on code with
 * string-literal contents blanked, so doc comments and message text cannot
 * cause false positives.
 */
import { describe, expect, it } from 'vitest';

// ---------------------------------------------------------------------------
// Source loading
// ---------------------------------------------------------------------------

const rawSources: Record<string, string> = import.meta.glob(
  [
    '../../src/main.ts',
    '../../src/ui/**/*.ts',
    '../../src/crt/**/*.ts',
    '../../src/workers/**/*.ts',
  ],
  { query: '?raw', import: 'default', eager: true },
);

/** Map of workspace-relative path (e.g. `src/ui/session.ts`) to file text. */
const SOURCES: ReadonlyMap<string, string> = new Map(
  Object.entries(rawSources)
    .map(([key, text]): [string, string] => [key.replace(/^(?:\.\.\/)+/, ''), text])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
);

/** Requirement 18.3 modules, plus the two leaf helpers that must stay DOM-free. */
const PURE_FILES: readonly string[] = [
  'src/ui/session.ts',
  'src/ui/timeline.ts',
  'src/ui/proofDelta.ts',
  'src/ui/plantMapping.ts',
  'src/ui/plainEnglish.ts',
  'src/ui/ladderLayout.ts',
  'src/ui/receiptFormatter.ts',
  'src/ui/audioCue.ts',
  'src/ui/canvasSizing.ts',
  'src/ui/palette.ts',
  'src/crt/waveformLayout.ts',
];

const FUZZ_WORKER = 'src/workers/fuzzWorker.ts';
const ENGINE_DIRS = ['plc', 'verifier', 'presets'] as const;

// ---------------------------------------------------------------------------
// Lexer: strip comments, optionally blank string contents
// ---------------------------------------------------------------------------

interface LexedSource {
  /** Code with comments replaced by spaces; string literals intact. */
  readonly code: string;
  /** Code with comments and string-literal contents replaced by spaces. */
  readonly codeNoStrings: string;
  /** True when braces and template literals ended balanced (lexer stayed in sync). */
  readonly balanced: boolean;
}

/**
 * Minimal TypeScript lexer that handles line/block comments, quoted strings,
 * and template literals with nested `${...}` expressions. Newlines are kept so
 * line numbers stay accurate. Regex literals are not recognized; the `balanced`
 * flag (checked for every scanned file) detects a source that derails it.
 */
function lexSource(src: string): LexedSource {
  let code = '';
  let bare = '';
  const blank = (ch: string): string => (ch === '\n' ? '\n' : ' ');
  const templateBraceStack: number[] = [];
  let braceDepth = 0;
  let inTemplate = false;
  let i = 0;

  const readTemplateBody = (): void => {
    // Called just after an opening backtick or the closing `}` of `${...}`.
    inTemplate = true;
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
        inTemplate = false;
        return;
      }
      if (ch === '$' && src[i + 1] === '{') {
        code += '${';
        bare += '${';
        i += 2;
        templateBraceStack.push(braceDepth);
        braceDepth += 1;
        inTemplate = false;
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
  return {
    code,
    codeNoStrings: bare,
    balanced: braceDepth === 0 && templateBraceStack.length === 0 && !inTemplate,
  };
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

type RuleCategory = 'dom' | 'worker' | 'audio' | 'clock' | 'random' | 'network' | 'any' | 'fuzz';

interface PatternRule {
  readonly id: string;
  readonly category: RuleCategory;
  readonly pattern: RegExp;
  /** Ignore a match when the file declares that identifier itself (e.g. a local `type Event`). */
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

/** Rules for every file in scope (Requirements 18.4, 18.5, 18.6, 14.2). */
const GLOBAL_RULES: readonly PatternRule[] = [
  { id: 'math-random', category: 'random', pattern: /\bMath\s*\.\s*random\b/g },
  { id: 'date-now', category: 'clock', pattern: /\bDate\s*\.\s*now\b/g },
  {
    id: 'network',
    category: 'network',
    pattern: word(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon']),
  },
  { id: 'any-annotation', category: 'any', pattern: /:\s*any(?![\w$])/g },
  { id: 'any-assertion', category: 'any', pattern: /\bas\s+any(?![\w$])/g },
  { id: 'any-generic', category: 'any', pattern: /[<,|&]\s*any\s*(?=[>,|&[\]])/g },
  { id: 'any-array', category: 'any', pattern: /(?<![\w$])any\s*\[\s*\]/g },
];

/** Extra rules for the pure modules (Requirements 18.3, 18.4, 10.18). */
const PURE_RULES: readonly PatternRule[] = [
  {
    id: 'dom-global',
    category: 'dom',
    pattern: word([
      'window', 'document', 'navigator', 'self', 'location', 'history', 'screen',
      'localStorage', 'sessionStorage', 'indexedDB', 'globalThis',
      'Window', 'Document', 'HTMLElement', 'HTMLCanvasElement', 'Element', 'Node', 'Event',
      'EventTarget', 'MouseEvent', 'KeyboardEvent', 'MessageEvent', 'CanvasRenderingContext2D',
      'Path2D', 'OffscreenCanvas', 'ImageData', 'Image', 'DOMParser', 'ResizeObserver',
      'MutationObserver', 'IntersectionObserver', 'TextEncoder', 'TextDecoder',
      'alert', 'Blob', 'FileReader', 'URL', 'postMessage', 'addEventListener',
      'removeEventListener', 'getComputedStyle', 'matchMedia',
    ]),
    skipLocalDeclarations: true,
  },
  { id: 'dom-element-type', category: 'dom', pattern: /(?<![\w$])(?:HTML|SVG)\w*Element(?![\w$])/g },
  { id: 'worker', category: 'worker', pattern: word(['Worker', 'SharedWorker', 'importScripts']), skipLocalDeclarations: true },
  {
    id: 'audio',
    category: 'audio',
    pattern: word([
      'Audio', 'AudioContext', 'webkitAudioContext', 'AudioNode', 'AudioParam', 'OscillatorNode',
      'GainNode', 'BaseAudioContext',
    ]),
    skipLocalDeclarations: true,
  },
  {
    id: 'clock',
    category: 'clock',
    pattern: word([
      'Date', 'performance', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
      'requestAnimationFrame', 'cancelAnimationFrame', 'queueMicrotask',
    ]),
    skipLocalDeclarations: true,
  },
  { id: 'random', category: 'random', pattern: word(['crypto', 'getRandomValues', 'randomUUID']) },
];

/** Rules matched against raw text for every file, because these directives live in comments. */
const DIRECTIVE_RULES: readonly PatternRule[] = [
  { id: 'ts-ignore', category: 'any', pattern: /@ts-(?:ignore|nocheck)\b/g },
];

/**
 * Pure modules may not pull in DOM/Node/worker typings via a triple-slash directive.
 * The Fuzz_Worker legitimately declares `lib="webworker"`, so this is not global.
 */
const PURE_DIRECTIVE_RULES: readonly PatternRule[] = [
  {
    id: 'reference-dom-or-node',
    category: 'dom',
    pattern: /\/\/\/\s*<reference\s+(?:lib|types)\s*=\s*["'](?:dom[\w.]*|node|webworker)["']/gi,
  },
];

const FUZZ_RULE: PatternRule = { id: 'fuzz-program', category: 'fuzz', pattern: word(['fuzzProgram']) };

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly match: string;
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let k = 0; k < index; k += 1) if (text[k] === '\n') line += 1;
  return line;
}

function runDirectiveRules(file: string, src: string, rules: readonly PatternRule[]): readonly Violation[] {
  return rules.flatMap((rule) =>
    [...src.matchAll(rule.pattern)].map(
      (m): Violation => ({ file, line: lineOf(src, m.index), rule: rule.id, match: m[0] }),
    ),
  );
}

function runPatternRules(
  file: string,
  codeNoStrings: string,
  rules: readonly PatternRule[],
): readonly Violation[] {
  const out: Violation[] = [];
  const declared = localDeclarations(codeNoStrings);
  for (const rule of rules) {
    for (const m of codeNoStrings.matchAll(rule.pattern)) {
      if (rule.skipLocalDeclarations === true && declared.has(m[0])) continue;
      out.push({ file, line: lineOf(codeNoStrings, m.index), rule: rule.id, match: m[0] });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

const IMPORT_PATTERN =
  /(?:\bimport\s+(?:type\s+)?(?:[^'"`;]*?\s+from\s+)?|\bexport\s+(?:type\s+)?[^'"`;]*?\s+from\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)(['"])([^'"]*)\1/g;

interface ImportRef {
  readonly spec: string;
  readonly index: number;
}

function importSpecifiers(code: string): readonly ImportRef[] {
  return [...code.matchAll(IMPORT_PATTERN)].map((m) => ({ spec: m[2] ?? '', index: m.index }));
}

/** Resolve a relative specifier against the importing file, POSIX style, without extension. */
function resolveRelative(fromFile: string, spec: string): string {
  const parts = fromFile.split('/').slice(0, -1);
  for (const seg of (spec.split('?')[0] ?? '').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/').replace(/\.ts$/, '');
}

const isRelative = (spec: string): boolean => spec.startsWith('.') || spec.startsWith('/');

/** The engine directory a resolved path lies in, if any. */
function engineDirOf(target: string): (typeof ENGINE_DIRS)[number] | undefined {
  return ENGINE_DIRS.find((d) => target === `src/${d}` || target.startsWith(`src/${d}/`));
}

/** Engine_API entry: `src/<dir>/index` (or the bare directory, which resolves to it). */
function isEngineIndex(target: string): boolean {
  return ENGINE_DIRS.some((d) => target === `src/${d}/index` || target === `src/${d}`);
}

function engineBoundaryViolations(file: string, code: string): readonly Violation[] {
  const out: Violation[] = [];
  for (const { spec, index } of importSpecifiers(code)) {
    if (!isRelative(spec)) continue;
    const target = resolveRelative(file, spec);
    if (engineDirOf(target) !== undefined && !isEngineIndex(target)) {
      out.push({ file, line: lineOf(code, index), rule: 'engine-deep-import', match: spec });
    }
  }
  return out;
}

/** Pure modules may import only the Engine_API or other pure modules. */
function pureImportViolations(file: string, code: string): readonly Violation[] {
  const out: Violation[] = [];
  const pureTargets = new Set(PURE_FILES.map((f) => f.replace(/\.ts$/, '')));
  for (const { spec, index } of importSpecifiers(code)) {
    const bad = (rule: string): void => {
      out.push({ file, line: lineOf(code, index), rule, match: spec });
    };
    if (!isRelative(spec)) {
      bad('pure-package-import');
      continue;
    }
    const target = resolveRelative(file, spec);
    if (engineDirOf(target) !== undefined) continue; // boundary rule judges these
    if (!pureTargets.has(target)) bad('pure-impure-import');
  }
  return out;
}

/** Engine modules a file imports, resolved and extension-free. */
function engineImports(file: string, code: string): readonly string[] {
  return importSpecifiers(code)
    .filter(({ spec }) => isRelative(spec))
    .map(({ spec }) => resolveRelative(file, spec))
    .filter((t) => engineDirOf(t) !== undefined);
}

// ---------------------------------------------------------------------------
// Per-file checks
// ---------------------------------------------------------------------------

/** Every guard that applies to `file`; `pure` selects the stricter pure-module rules. */
function findViolations(file: string, src: string, pure: boolean): readonly Violation[] {
  const { code, codeNoStrings } = lexSource(src);
  const out: Violation[] = [];
  out.push(...runDirectiveRules(file, src, DIRECTIVE_RULES));
  out.push(...runPatternRules(file, codeNoStrings, GLOBAL_RULES));
  out.push(...engineBoundaryViolations(file, code));
  if (pure) {
    out.push(...runDirectiveRules(file, src, PURE_DIRECTIVE_RULES));
    out.push(...runPatternRules(file, codeNoStrings, PURE_RULES));
    out.push(...pureImportViolations(file, code));
  }
  if (file !== FUZZ_WORKER) out.push(...runPatternRules(file, codeNoStrings, [FUZZ_RULE]));
  return out;
}

function format(vs: readonly Violation[]): string {
  return vs.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.match}`).join('\n');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('UI purity: source discovery', () => {
  it('loads the entry point, UI, CRT, and worker sources', () => {
    const files = [...SOURCES.keys()];
    for (const f of files) {
      expect(/^src\/(?:main\.ts|ui\/|crt\/|workers\/)/.test(f), f).toBe(true);
    }
    for (const expected of ['src/main.ts', 'src/ui/app.ts', 'src/crt/renderer.ts', FUZZ_WORKER, ...PURE_FILES]) {
      expect(files, expected).toContain(expected);
    }
  });

  it('lexes every file with balanced braces and templates', () => {
    const unbalanced = [...SOURCES].filter(([, src]) => !lexSource(src).balanced).map(([f]) => f);
    expect(unbalanced).toEqual([]);
  });
});

describe('UI purity: pure modules (Requirement 18.3)', () => {
  it('use no DOM, Worker, Audio, clock, timer, or random identifier and import only pure modules or the Engine_API', () => {
    const violations = PURE_FILES.flatMap((file) => {
      const src = SOURCES.get(file) ?? '';
      const { code, codeNoStrings } = lexSource(src);
      return [
        ...runDirectiveRules(file, src, PURE_DIRECTIVE_RULES),
        ...runPatternRules(file, codeNoStrings, PURE_RULES),
        ...pureImportViolations(file, code),
      ];
    });
    expect(format(violations)).toBe('');
  });
});

describe('UI purity: engine boundary (Requirements 18.2, 14.2, 14.11, 11.9)', () => {
  it('reaches the engine only through src/plc/index, src/verifier/index, and src/presets/index', () => {
    const violations = [...SOURCES].flatMap(([file, src]) => engineBoundaryViolations(file, lexSource(src).code));
    expect(format(violations)).toBe('');
  });

  it('imports fuzzProgram only in the Fuzz_Worker', () => {
    const violations = [...SOURCES]
      .filter(([file]) => file !== FUZZ_WORKER)
      .flatMap(([file, src]) => runPatternRules(file, lexSource(src).codeNoStrings, [FUZZ_RULE]));
    expect(format(violations)).toBe('');
  });

  it('has the Fuzz_Worker import fuzzProgram from src/verifier/index and nothing else from the engine', () => {
    const src = SOURCES.get(FUZZ_WORKER) ?? '';
    const { code, codeNoStrings } = lexSource(src);
    expect(codeNoStrings).toMatch(/\bfuzzProgram\b/);
    const engine = engineImports(FUZZ_WORKER, code);
    expect(engine.length).toBeGreaterThan(0);
    for (const target of engine) expect(target).toBe('src/verifier/index');
    expect(importSpecifiers(code).some(({ spec }) => resolveRelative(FUZZ_WORKER, spec) === 'src/verifier/index')).toBe(true);
  });

  it('keeps src/ui/session.ts free of any ../plc/scan import', () => {
    const file = 'src/ui/session.ts';
    const targets = importSpecifiers(lexSource(SOURCES.get(file) ?? '').code)
      .filter(({ spec }) => isRelative(spec))
      .map(({ spec }) => resolveRelative(file, spec));
    expect(targets.filter((t) => t === 'src/plc/scan' || t.startsWith('src/plc/scan/'))).toEqual([]);
  });
});

describe('UI purity: determinism, network, and typing (Requirements 18.4, 18.5, 18.6)', () => {
  it('has no Math.random, Date.now, network API, any type, or ts-ignore/ts-nocheck in any UI file', () => {
    const violations = [...SOURCES].flatMap(([file, src]) => [
      ...runDirectiveRules(file, src, DIRECTIVE_RULES),
      ...runPatternRules(file, lexSource(src).codeNoStrings, GLOBAL_RULES),
    ]);
    expect(format(violations)).toBe('');
  });
});

describe('UI purity matcher self-check', () => {
  const rulesHit = (file: string, src: string, pure = PURE_FILES.includes(file)): readonly string[] =>
    findViolations(file, src, pure).map((v) => v.rule);
  const pureFile = 'src/ui/session.ts';
  const shellFile = 'src/ui/app.ts';

  it('flags synthetic violations in pure modules', () => {
    const cases: readonly (readonly [string, string])[] = [
      ['const w = window.innerWidth;', 'dom-global'],
      ['document.body;', 'dom-global'],
      ['const c: CanvasRenderingContext2D | null = null;', 'dom-global'],
      ['const b: HTMLButtonElement | null = null;', 'dom-element-type'],
      ['const w = new Worker(u);', 'worker'],
      ['const a = new AudioContext();', 'audio'],
      ['const a = new Audio();', 'audio'],
      ['const t = Date.now();', 'clock'],
      ['const p = performance.now();', 'clock'],
      ['setTimeout(f, 1);', 'clock'],
      ['requestAnimationFrame(f);', 'clock'],
      ['const r = Math.random();', 'math-random'],
      ['const r = crypto.getRandomValues(a);', 'random'],
      ["import { draw } from './app';", 'pure-impure-import'],
      ["import fc from 'fast-check';", 'pure-package-import'],
      ["import { stepScanCycle } from '../plc/scan';", 'engine-deep-import'],
      ["import { runBfs } from '../verifier/bfs';", 'engine-deep-import'],
      ["export { PRESET_REGISTRY } from '../presets/registry';", 'engine-deep-import'],
      ["const m = await import('../plc/kernel');", 'engine-deep-import'],
      ["import { fuzzProgram } from '../verifier/index';", 'fuzz-program'],
      ['const f = verifier.fuzzProgram;', 'fuzz-program'],
      ['void fetch(u);', 'network'],
      ['new XMLHttpRequest();', 'network'],
      ['new WebSocket(u);', 'network'],
      ['new EventSource(u);', 'network'],
      ['navigator.sendBeacon(u);', 'network'],
      ['let x: any = 1;', 'any-annotation'],
      ['const y = x as any;', 'any-assertion'],
      ['const m: Map<string, any> = new Map();', 'any-generic'],
      ['type T = any[];', 'any-array'],
      ['// @ts-ignore\nconst a = 1;', 'ts-ignore'],
      ['/* @ts-nocheck */', 'ts-ignore'],
      ['/// <reference lib="dom" />', 'reference-dom-or-node'],
    ];
    for (const [src, rule] of cases) expect(rulesHit(pureFile, src), src).toContain(rule);
  });

  it('applies only global rules to impure shell files, including the worker webworker reference', () => {
    expect(rulesHit(FUZZ_WORKER, '/// <reference lib="webworker" />\nconst a = 1;')).toEqual([]);
    expect(rulesHit(shellFile, 'const w = window.innerWidth; const c = new AudioContext();')).toEqual([]);
    expect(rulesHit(shellFile, 'const t = Date.now();')).toContain('date-now');
    expect(rulesHit(shellFile, 'const r = Math.random();')).toContain('math-random');
    expect(rulesHit(shellFile, "import { stepScanCycle } from '../plc/scan';")).toContain('engine-deep-import');
    expect(rulesHit(shellFile, "import { fuzzProgram } from '../verifier/index';")).toContain('fuzz-program');
  });

  it('allows fuzzProgram only in the Fuzz_Worker and accepts index imports', () => {
    expect(rulesHit(FUZZ_WORKER, "import { fuzzProgram } from '../verifier/index';\nfuzzProgram(a, b, c);")).toEqual([]);
    expect(rulesHit(FUZZ_WORKER, "import { fuzzProgram } from '../verifier/fuzz';")).toContain('engine-deep-import');
    expect(rulesHit('src/ui/x.ts', "import { a } from '../plc';")).toEqual([]);
    expect(rulesHit('src/ui/x.ts', "import { a } from '../plc/index.ts';")).toEqual([]);
    expect(rulesHit('src/main.ts', "import { a } from './plc/index';")).toEqual([]);
  });

  it('ignores comments, string contents, and identifiers that only contain a forbidden word', () => {
    const clean: readonly (readonly [string, string])[] = [
      [pureFile, '// uses window, Date.now(), Math.random, and fuzzProgram\nconst a = 1;'],
      [pureFile, '/** AudioContext, Worker, fetch, type: any */\nconst a = 1;'],
      [pureFile, "throw new Error('document has window: any via fetch');"],
      [pureFile, 'const s = `fetch the Date for ${name} now`;'],
      [pureFile, 'let any = false; any = true; const windowed = 1; const updatedAt = 2;'],
      [pureFile, 'interface Node { readonly off: number }\nconst n: Node = { off: 0 };'],
      [pureFile, 'type FuzzWorkerRequest = { readonly id: number };'],
      [pureFile, "import { circuitDigest } from '../plc/index';\nimport { PALETTE } from './palette';"],
      ['src/crt/waveformLayout.ts', "import type { ActiveTimeline } from '../ui/session';"],
    ];
    for (const [file, src] of clean) expect(rulesHit(file, src), src).toEqual([]);
  });

  it('keeps the lexer balanced across templates with nested expressions', () => {
    expect(lexSource('const a = `x ${f({ b: 1 })} y ${`z`}`;').balanced).toBe(true);
    expect(lexSource('const a = {').balanced).toBe(false);
  });
});
