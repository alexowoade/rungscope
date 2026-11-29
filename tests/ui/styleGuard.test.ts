/// <reference types="vite/client" />
/**
 * Style guard for `src/style.css` (instrument-ui task 33.2; Requirements 1.3, 1.4, 1.5, 1.7, 11.8).
 *
 * Asserts that the stylesheet declares the palette hex values from `src/ui/palette.ts`, keeps the
 * Reference_Viewport (1280 x 720) no-scroll rule and the smaller-viewport vertical-scroll rule,
 * keeps the CSS scanline overlay at alpha <= 0.15, wraps animations in a reduced-motion query,
 * and references no external origin.
 *
 * The CSS is loaded with Vite's `import.meta.glob` (`?raw`), so the test uses no Node built-ins.
 */
import { describe, expect, it } from 'vitest';
import { PALETTE } from '../../src/ui/palette';

const rawCss: Record<string, string> = import.meta.glob('../../src/style.css', {
  query: '?raw',
  import: 'default',
  eager: true,
});

const CSS_ENTRY = Object.entries(rawCss).find(([key]) => key.endsWith('/src/style.css'));
const CSS: string = CSS_ENTRY === undefined ? '' : CSS_ENTRY[1];

/** Comments removed and whitespace collapsed, so patterns do not depend on formatting. */
const CODE = CSS.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ');

/** Returns the text between the braces opened at `open` (index of `{`), honoring nesting. */
function blockBody(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return text.slice(open + 1);
}

interface Block {
  /** Prelude, e.g. a selector list or `@media (...)`. */
  readonly head: string;
  readonly body: string;
}

/** Top-level blocks of `text` (nested blocks stay inside `body`). */
function topLevelBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let cursor = 0;
  for (;;) {
    const open = text.indexOf('{', cursor);
    if (open < 0) return blocks;
    const body = blockBody(text, open);
    blocks.push({ head: text.slice(cursor, open).trim(), body });
    cursor = open + body.length + 2;
  }
}

const TOP = topLevelBlocks(CODE);

function mediaBlocks(): Block[] {
  return TOP.filter((b) => b.head.startsWith('@media'));
}

/** Rules (selector + declarations) found at top level or one `@media` level down. */
function allRules(): Block[] {
  const rules: Block[] = [];
  for (const block of TOP) {
    if (block.head.startsWith('@media')) rules.push(...topLevelBlocks(block.body));
    else if (!block.head.startsWith('@')) rules.push(block);
  }
  return rules;
}

function rulesFor(selector: string): Block[] {
  return allRules().filter((r) => r.head.split(',').some((s) => s.trim() === selector));
}

const REQUIRED_VARS: Record<string, string> = {
  '--rs-bezel-dark': PALETTE.bezelDark,
  '--rs-bezel-light': PALETTE.bezelLight,
  '--rs-crt-glass': PALETTE.crtGlass,
  '--rs-phosphor': PALETTE.phosphor,
  '--rs-dim-phosphor': PALETTE.dimPhosphor,
  '--rs-warning': PALETTE.warning,
  '--rs-fault': PALETTE.fault,
};

function declaredValue(body: string, property: string): string | undefined {
  const match = new RegExp(`(?:^|[;\\s])${property.replace(/-/g, '\\-')}\\s*:\\s*([^;]+)`, 'i').exec(body);
  return match === null ? undefined : (match[1] ?? '').trim();
}

describe('src/style.css is loaded', () => {
  it('exists and is non-empty', () => {
    expect(CSS_ENTRY, 'src/style.css must exist').toBeDefined();
    expect(CSS.length).toBeGreaterThan(0);
  });
});

describe('palette custom properties match src/ui/palette.ts (Requirement 1.5)', () => {
  const rootBody = rulesFor(':root').map((r) => r.body).join(' ');

  it.each(Object.entries(REQUIRED_VARS))('%s is declared as %s on :root', (name, hex) => {
    expect(declaredValue(rootBody, name)?.toLowerCase()).toBe(hex);
  });

  it('every PALETTE hex value appears in the stylesheet', () => {
    const lower = CODE.toLowerCase();
    for (const hex of Object.values(PALETTE)) {
      expect(lower, `missing ${hex}`).toContain(hex);
    }
  });

  it('declares no hex colour outside the palette', () => {
    const palette = new Set<string>(Object.values(PALETTE));
    const hexes = (CODE.match(/#[0-9a-fA-F]{3,8}\b(?![^{]*\{)/g) ?? []).map((h) => h.toLowerCase());
    // Selectors like `#app` are not colours; keep only 6-digit hex literals used as values.
    const colours = hexes.filter((h) => /^#[0-9a-f]{6}$/.test(h));
    for (const colour of colours) expect(palette.has(colour), `${colour} is not in PALETTE`).toBe(true);
  });
});

describe('viewport rules (Requirements 1.3, 1.4)', () => {
  const noScroll = mediaBlocks().filter((b) => /min-width:\s*1280px/.test(b.head) && /min-height:\s*720px/.test(b.head));

  it('has a (min-width: 1280px) and (min-height: 720px) media rule', () => {
    expect(noScroll.length).toBeGreaterThan(0);
  });

  it('hides page-level overflow at or above the Reference_Viewport', () => {
    const rules = noScroll.flatMap((b) => topLevelBlocks(b.body));
    const hidden = rules.some(
      (r) => /(^|,)\s*(html|body)\s*(,|$)/.test(r.head) && declaredValue(r.body, 'overflow') === 'hidden',
    );
    expect(hidden).toBe(true);
  });

  it('allows vertical page scroll below the Reference_Viewport', () => {
    const below = mediaBlocks().filter(
      (b) => /max-width:\s*1279px/.test(b.head) && /max-height:\s*719px/.test(b.head),
    );
    expect(below.length).toBeGreaterThan(0);
    const rules = below.flatMap((b) => topLevelBlocks(b.body));
    const scrolls = rules.some(
      (r) => /(^|,)\s*(html|body)\s*(,|$)/.test(r.head) && declaredValue(r.body, 'overflow-y') === 'auto',
    );
    expect(scrolls).toBe(true);
  });

  it('never sets a 100%-height overflow:hidden page rule outside the Reference_Viewport query', () => {
    const unconditional = TOP.filter((b) => !b.head.startsWith('@')).filter((b) =>
      /(^|,)\s*(html|body)\s*(,|$)/.test(b.head),
    );
    for (const rule of unconditional) expect(declaredValue(rule.body, 'overflow')).not.toBe('hidden');
  });

  it('lets the Ladder_Panel scroll vertically inside its own region', () => {
    const ladder = rulesFor('.rs-ladder');
    expect(ladder.some((r) => ['auto', 'scroll'].includes(declaredValue(r.body, 'overflow-y') ?? ''))).toBe(true);
  });
});

describe('Plant banner and diagnostic strip never clip text (task 42; Requirements 1.3, 1.4, 5.5, 12.1)', () => {
  const bannerRules = allRules().filter((r) => /\.rs-plant__banner(?![\w-]*--)/.test(r.head));
  const bannerTextRules = allRules().filter((r) => /\.rs-plant__banner(-heading|-detail)?$/.test(r.head.trim()));

  it('has rules for the banner, its heading and its detail text', () => {
    expect(bannerRules.length).toBeGreaterThan(0);
    for (const sel of ['.rs-plant__banner', '.rs-plant__banner-heading', '.rs-plant__banner-detail']) {
      expect(rulesFor(sel).length, sel).toBeGreaterThan(0);
    }
  });

  it('never uses nowrap, ellipsis, a fixed height or hidden overflow on .rs-plant__banner*', () => {
    expect(bannerTextRules.length).toBeGreaterThan(0);
    for (const rule of bannerTextRules) {
      expect(declaredValue(rule.body, 'white-space'), rule.head).not.toBe('nowrap');
      expect(declaredValue(rule.body, 'text-overflow'), rule.head).toBeUndefined();
      expect(declaredValue(rule.body, 'overflow'), rule.head).not.toBe('hidden');
      expect(declaredValue(rule.body, 'max-height'), rule.head).toBeUndefined();
      expect(declaredValue(rule.body, 'height'), rule.head).toBeUndefined();
    }
  });

  it('lets the banner heading and detail wrap', () => {
    for (const sel of ['.rs-plant__banner-heading', '.rs-plant__banner-detail']) {
      const rules = rulesFor(sel);
      expect(rules.some((r) => declaredValue(r.body, 'white-space') === 'normal'), `${sel} white-space`).toBe(true);
      expect(
        rules.some((r) => ['anywhere', 'break-word'].includes(declaredValue(r.body, 'overflow-wrap') ?? '')),
        `${sel} overflow-wrap`,
      ).toBe(true);
    }
    expect(rulesFor('.rs-plant__banner').some((r) => declaredValue(r.body, 'min-width') === '0')).toBe(true);
  });

  it('sizes the plant row to its content instead of a fixed height', () => {
    const app = rulesFor('#app').map((r) => declaredValue(r.body, 'grid-template-rows') ?? '');
    const rows = app.find((v) => v.length > 0) ?? '';
    // Row order: bezel, plant, main, diag. The plant row must be `auto` and not a fixed length.
    expect(rows.trim().split(/\s+/).slice(0, 2)).toEqual(['auto', 'auto']);
  });

  it('lets every diagnostic panel shrink and scroll vertically inside itself', () => {
    const panel = rulesFor('.rs-diag__panel');
    expect(panel.some((r) => declaredValue(r.body, 'min-height') === '0')).toBe(true);
    expect(panel.some((r) => declaredValue(r.body, 'overflow-y') === 'auto')).toBe(true);
    expect(panel.some((r) => declaredValue(r.body, 'min-width') === '0')).toBe(true);
  });

  it('grows the diagnostic row with its content up to a ceiling, with a floor on the main row', () => {
    const rows = rulesFor('#app')
      .map((r) => declaredValue(r.body, 'grid-template-rows') ?? '')
      .find((v) => v.length > 0) ?? '';
    expect(rows).toMatch(/fit-content\(/);
    expect(rows).toMatch(/minmax\(var\(--rs-main-min-height\),\s*1fr\)/);
    expect(rulesFor('.rs-diag').some((r) => /^var\(--rs-diag-height\)$/.test(declaredValue(r.body, 'min-height') ?? ''))).toBe(
      true,
    );
  });

  it('gives the Causal Blame panel the largest flex share', () => {
    const grow = (sel: string): number =>
      Math.max(0, ...rulesFor(sel).map((r) => Number(declaredValue(r.body, 'flex-grow') ?? 0)));
    const blame = grow('.rs-diag__blame');
    expect(blame).toBeGreaterThan(1);
    expect(blame).toBeGreaterThan(grow('.rs-diag__delta'));
  });

  it('wraps blame sentences instead of overflowing sideways', () => {
    expect(
      rulesFor('.rs-diag__blame-line').some((r) => ['anywhere', 'break-word'].includes(declaredValue(r.body, 'overflow-wrap') ?? '')),
    ).toBe(true);
  });
});

describe('CRT scanline overlay (Requirement 11.8)', () => {
  const overlay = rulesFor('.rs-crt__screen::after');

  it('has a scanline overlay rule', () => {
    expect(overlay.length).toBeGreaterThan(0);
  });

  it('uses an alpha of at most 0.15 for every colour stop', () => {
    const alphas = overlay.flatMap((r) =>
      [...r.body.matchAll(/rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)/g)].map((m) => Number(m[1])),
    );
    expect(alphas.length).toBeGreaterThan(0);
    for (const alpha of alphas) expect(alpha).toBeLessThanOrEqual(0.15);
  });

  it('does not intercept pointer events', () => {
    expect(overlay.some((r) => declaredValue(r.body, 'pointer-events') === 'none')).toBe(true);
  });
});

describe('motion', () => {
  it('declares animations only inside a prefers-reduced-motion: no-preference query', () => {
    const outside = TOP.filter((b) => !b.head.startsWith('@')).filter((b) => /\banimation(-name)?\s*:/.test(b.body));
    expect(outside).toEqual([]);
    const inside = mediaBlocks().filter((b) => /prefers-reduced-motion:\s*no-preference/.test(b.head));
    const animated = mediaBlocks().filter((b) => /\banimation(-name)?\s*:/.test(b.body));
    for (const block of animated) expect(inside).toContain(block);
  });
});

describe('no external origin (Requirement 1.7)', () => {
  it('contains no absolute or protocol-relative URL', () => {
    expect(CODE.match(/\b(?:https?|wss?|ftp):\/\/[^\s"'<>)]*/gi) ?? []).toEqual([]);
    expect(CODE.match(/(?:url\(\s*|@import\s+)["']?\s*\/\/[^\s"')]+/gi) ?? []).toEqual([]);
  });

  it('has no @import and no remote @font-face source', () => {
    expect(CODE).not.toMatch(/@import\b/i);
    expect(CODE).not.toMatch(/@font-face[^}]*url\(\s*["']?https?:/i);
  });
});
