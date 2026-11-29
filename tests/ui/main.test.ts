// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Bootstrap tests for src/main.ts (Requirement 1.8): a missing #app mount element fails loudly
 * with an error naming #app; a present one is handed to mountInstrument. `src/ui/app` is mocked
 * so only the bootstrap wiring is exercised, and main.ts is re-imported fresh for every case.
 */
vi.mock('../../src/ui/app', () => ({ mountInstrument: vi.fn() }));

// Loaded via `?raw` glob so the test needs no Node built-ins (same technique as tests/ui/assets.test.ts).
const rawMain: Record<string, string> = import.meta.glob('../../src/main.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
});

describe('src/main.ts bootstrap', () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.clearAllMocks();
  });

  it('throws an Error naming #app when the mount element is missing', async () => {
    const app = await import('../../src/ui/app');

    await expect(import('../../src/main')).rejects.toThrow(Error);
    vi.resetModules();
    await expect(import('../../src/main')).rejects.toThrow(/#app/);
    expect(app.mountInstrument).not.toHaveBeenCalled();
  });

  it('calls mountInstrument exactly once with the #app element when present', async () => {
    const root = document.createElement('div');
    root.id = 'app';
    document.body.appendChild(root);

    const app = await import('../../src/ui/app');
    await expect(import('../../src/main')).resolves.toBeDefined();

    expect(app.mountInstrument).toHaveBeenCalledTimes(1);
    expect(app.mountInstrument).toHaveBeenCalledWith(root);
  });

  it('imports the global stylesheet ./style.css', () => {
    const source = rawMain['../../src/main.ts'];
    expect(source).toBeDefined();
    expect(source).toMatch(/^import\s+['"]\.\/style\.css['"];?$/m);
  });

  it('ignores elements that are not #app and still throws', async () => {
    const other = document.createElement('div');
    other.id = 'application';
    document.body.appendChild(other);

    const app = await import('../../src/ui/app');
    await expect(import('../../src/main')).rejects.toThrow(/#app/);
    expect(app.mountInstrument).not.toHaveBeenCalled();
  });
});
