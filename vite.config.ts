import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';

/**
 * WebAssembly engines (Jolt physics, Recast navigation) shipped gzip-compressed as `.wasm.bin`
 * files the game unpacks itself with DecompressionStream, so each is ~60% smaller on the wire
 * whether or not the web server compresses .wasm. They're named .bin so no server labels them
 * `Content-Encoding: gzip`; if one unpacks a file anyway, the magic-number check takes the bytes
 * as they are. `import { loadWasm } from 'virtual:wasm-gz'` → `loadWasm('jolt')` resolves to the
 * bytes, or null in browsers without DecompressionStream (iOS < 16.4), which then fetch the
 * engine's own uncompressed .wasm as usual.
 */
function wasmGz(files: Record<string, string>): Plugin {
  const require = createRequire(import.meta.url);
  const VIRTUAL = '\0wasm-gz';
  const entries = Object.entries(files).map(([name, spec]) => {
    // A package export, or (for packages that don't export it) a path from the project root.
    const wasm = readFileSync(spec.startsWith('./') ? spec : require.resolve(spec));
    const gz = gzipSync(wasm, { level: 9 });
    return { name, gz, fileName: `assets/${name}-${createHash('sha256').update(gz).digest('hex').slice(0, 8)}.wasm.bin` };
  });
  let build = false;
  return {
    name: 'wasm-gz',
    enforce: 'pre',
    configResolved(c) {
      build = c.command === 'build';
    },
    resolveId(id) {
      if (id === 'virtual:wasm-gz') return VIRTUAL;
    },
    load(id) {
      if (id !== VIRTUAL) return;
      if (build) for (const e of entries) this.emitFile({ type: 'asset', fileName: e.fileName, source: e.gz });
      const map = Object.fromEntries(entries.map((e) => [e.name, e.fileName]));
      return `const FILES = ${JSON.stringify(map)};
export async function loadWasm(name) {
  if (typeof DecompressionStream === 'undefined') return null;
  const res = await fetch(new URL(FILES[name], document.baseURI));
  if (!res.ok) throw new Error(name + ' failed to download (' + res.status + ')');
  const bytes = await res.arrayBuffer();
  const head = new Uint8Array(bytes, 0, 2);
  if (head[0] !== 0x1f || head[1] !== 0x8b) return bytes;
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}`;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const e = entries.find((x) => (req.url ?? '').endsWith(x.fileName));
        if (!e) return next();
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(e.gz);
      });
    },
  };
}

const GAME_SERVER = {
  '/api': { target: 'http://127.0.0.1:3100', changeOrigin: false },
  '/ws': { target: 'ws://127.0.0.1:3100', ws: true },
};

export default defineConfig({
  // Relative base so the build works from a sub-folder (itch.io, GitHub Pages).
  base: './',
  plugins: [
    wasmGz({
      jolt: 'jolt-physics/jolt-physics.wasm.wasm',
      recast: './node_modules/@recast-navigation/wasm/dist/recast-navigation.wasm.wasm',
      effekseer: './src/vendor/effekseer/effekseer.wasm',
    }),
  ],
  // Their glue finds its .wasm next to itself (import.meta.url), which pre-bundling would break.
  optimizeDeps: { exclude: ['jolt-physics', '@recast-navigation/wasm', '@recast-navigation/core', 'recast-navigation'] },
  // The game server (server/, port 3100) behind the same origin, as nginx does in production.
  server: { proxy: GAME_SERVER },
  preview: { proxy: GAME_SERVER },
  // The navigation-mesh worker imports modules of its own.
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 2500,
  },
});
