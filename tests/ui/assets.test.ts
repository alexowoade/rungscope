/// <reference types="vite/client" />
/**
 * Static asset guard: `index.html` and `src/style.css` load every font, script, and style from
 * the built bundle and reference no other origin (instrument-ui Requirement 1.7).
 *
 * Sources are loaded with Vite's `import.meta.glob` (`?raw`) so the test needs no Node built-ins.
 * `src/style.css` is created by task 33.1. Until then the glob matches nothing and the CSS check
 * is skipped, so the test does not fail spuriously. Once the file exists, it is scanned
 * automatically with no test change.
 */
import { describe, expect, it } from 'vitest';

const rawAssets: Record<string, string> = import.meta.glob(['../../index.html', '../../src/style.css'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

function assetText(path: string): string | undefined {
  const entry = Object.entries(rawAssets).find(([key]) => key.endsWith(`/${path}`));
  return entry === undefined ? undefined : entry[1];
}

const HTML = assetText('index.html');
const CSS = assetText('src/style.css');

/** Absolute URL with a network scheme, e.g. `https://fonts.googleapis.com/...`. */
const SCHEME_URL = /\b(?:https?|wss?|ftp):\/\/[^\s"'<>)]*/gi;
/** Protocol-relative URL inside an HTML attribute value, `url(...)`, or `@import`. */
const PROTOCOL_RELATIVE_HTML = /\b(?:src|href|action|poster|data|srcset|content)\s*=\s*["']?\s*\/\/[^\s"'<>]+/gi;
const PROTOCOL_RELATIVE_CSS = /(?:url\(\s*|@import\s+)["']?\s*\/\/[^\s"')]+/gi;

function stripHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, ' ');
}

function stripCssComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ');
}

/** Returns every external-origin reference found in the (comment-stripped) text. */
function externalReferences(text: string, kind: 'html' | 'css'): string[] {
  const code = kind === 'html' ? stripHtmlComments(text) : stripCssComments(text);
  const relative = kind === 'html' ? PROTOCOL_RELATIVE_HTML : PROTOCOL_RELATIVE_CSS;
  return [...(code.match(SCHEME_URL) ?? []), ...(code.match(relative) ?? [])];
}

describe('external-origin detector', () => {
  it('flags absolute and protocol-relative references in HTML', () => {
    expect(externalReferences('<script src="https://cdn.example.com/x.js"></script>', 'html')).toHaveLength(1);
    expect(externalReferences('<link rel="stylesheet" href="//fonts.example.com/a.css">', 'html')).toHaveLength(1);
    expect(externalReferences('<img src="http://example.com/a.png">', 'html')).toHaveLength(1);
  });

  it('flags absolute and protocol-relative references in CSS', () => {
    expect(externalReferences("@import url('https://fonts.googleapis.com/css?family=VT323');", 'css')).not.toHaveLength(0);
    expect(externalReferences('@import "//fonts.example.com/a.css";', 'css')).toHaveLength(1);
    expect(externalReferences('a { background: url(//cdn.example.com/a.png); }', 'css')).toHaveLength(1);
  });

  it('accepts local references and ignores comments', () => {
    expect(externalReferences('<script type="module" src="/src/main.ts"></script>', 'html')).toEqual([]);
    expect(externalReferences('<!-- https://example.com -->', 'html')).toEqual([]);
    expect(externalReferences('a { background: url(data:image/png;base64,AAAA); } /* https://x.com */', 'css')).toEqual([]);
    expect(externalReferences('@font-face { src: url("./fonts/a.woff2"); }', 'css')).toEqual([]);
  });
});

describe('static assets reference no external origin (Requirement 1.7)', () => {
  it('index.html exists and references no external origin', () => {
    expect(HTML, 'index.html must be present at the project root').toBeDefined();
    expect(externalReferences(HTML ?? '', 'html')).toEqual([]);
  });

  it('index.html loads its entry script from the local bundle', () => {
    const scripts = [...stripHtmlComments(HTML ?? '').matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map(
      (m) => m[1] ?? '',
    );
    expect(scripts.length).toBeGreaterThan(0);
    for (const src of scripts) {
      expect(src.startsWith('/') && !src.startsWith('//')).toBe(true);
    }
  });

  it('src/style.css (once it exists) references no external origin', () => {
    if (CSS === undefined) {
      // Created by task 33.1; nothing to scan yet.
      return;
    }
    expect(externalReferences(CSS, 'css')).toEqual([]);
  });
});
