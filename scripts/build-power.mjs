/**
 * Bundles src/mcp/server.ts into powers/rungscope-verifier/scripts/mcp-server.mjs.
 *
 * The output is a single ESM file with every dependency inlined, so the power runs with plain
 * `node` and needs no node_modules. Uses Vite's JS API (SSR build, Node target).
 */
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));

await build({
  root,
  configFile: false,
  logLevel: 'warn',
  publicDir: false,
  ssr: { noExternal: true },
  build: {
    ssr: 'src/mcp/server.ts',
    target: 'node20',
    outDir: 'powers/rungscope-verifier/scripts',
    emptyOutDir: false,
    minify: false,
    sourcemap: false,
    rollupOptions: {
      output: { format: 'es', entryFileNames: 'mcp-server.mjs' },
    },
  },
});
