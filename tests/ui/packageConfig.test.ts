/// <reference types="vite/client" />
/**
 * Package configuration guard (instrument-ui task 37.2; Requirement 1.6).
 *
 * `package.json` must declare `fast-check` as its only runtime dependency, and neither
 * `dependencies` nor `devDependencies` may pull in a heavy UI framework.
 *
 * `package.json` is loaded with Vite's `import.meta.glob` (`?raw`) and parsed with `JSON.parse`,
 * so the test needs neither Node built-ins nor `resolveJsonModule`.
 */
import { describe, expect, it } from 'vitest';

const rawPackage: Record<string, string> = import.meta.glob('../../package.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});

const PACKAGE_ENTRY = Object.entries(rawPackage).find(([key]) => key.endsWith('/package.json'));
const PACKAGE_TEXT: string = PACKAGE_ENTRY === undefined ? '' : PACKAGE_ENTRY[1];

interface PackageManifest {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
}

function parseManifest(text: string): PackageManifest {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null) throw new Error('package.json is not an object');
  return parsed as PackageManifest;
}

const MANIFEST = parseManifest(PACKAGE_TEXT);

/** Heavy UI frameworks and component libraries the instrument must not depend on. */
const FORBIDDEN_UI_PACKAGES: readonly string[] = [
  'react',
  'react-dom',
  'preact',
  'vue',
  'svelte',
  'solid-js',
  'lit',
  '@angular/core',
  'angular',
  'jquery',
  'ember-source',
  'backbone',
  'alpinejs',
  'htmx.org',
  'three',
  'pixi.js',
  'd3',
  'chart.js',
  'tailwindcss',
  'bootstrap',
  '@mui/material',
];

describe('package.json (Requirement 1.6)', () => {
  it('is loaded', () => {
    expect(PACKAGE_ENTRY, 'package.json must be readable').toBeDefined();
  });

  it('declares fast-check as the only runtime dependency', () => {
    expect(Object.keys(MANIFEST.dependencies ?? {})).toEqual(['fast-check']);
  });

  it('declares no heavy UI framework in dependencies or devDependencies', () => {
    const declared = [...Object.keys(MANIFEST.dependencies ?? {}), ...Object.keys(MANIFEST.devDependencies ?? {})];
    const offenders = declared.filter(
      (name) =>
        FORBIDDEN_UI_PACKAGES.includes(name) ||
        /^@(?:angular|mui|chakra-ui|ant-design|mantine|emotion|radix-ui)\//.test(name) ||
        /^(?:react|vue|svelte|preact)-/.test(name),
    );
    expect(offenders).toEqual([]);
  });
});
