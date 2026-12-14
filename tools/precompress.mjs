/**
 * After `vite build`: writes a brotli (.br) and gzip (.gz) copy next to every compressible file in
 * dist/ (scripts, styles, the page, world data, glTF + .bin models, .wasm). The game server sends
 * them as they are (@fastify/static preCompressed), so nothing is compressed per request and
 * the files get the strongest settings: models and .wasm went out uncompressed before.
 */
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const ROOT = 'dist';
const TYPES = /\.(js|mjs|css|html|json|webmanifest|svg|txt|gltf|bin|glb|wasm|xml)$/;
// Already compressed by the build: a .wasm.bin is a gzip file the game unpacks itself.
const SKIP = /\.wasm\.bin$/;

async function* walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

let n = 0;
let before = 0;
let after = 0;
for await (const file of walk(ROOT)) {
  if (!TYPES.test(file) || SKIP.test(file)) continue;
  const { size } = await stat(file);
  if (size < 1024) continue;
  const buf = await readFile(file);
  const br = brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: size } });
  // Not worth it (textures inside a .glb, say): leave the file to be sent as it is.
  if (br.length > size * 0.92) continue;
  await writeFile(`${file}.br`, br);
  await writeFile(`${file}.gz`, gzipSync(buf, { level: 9 }));
  n++;
  before += size;
  after += br.length;
}
console.log(`precompressed ${n} files: ${(before / 1048576).toFixed(1)} MB → ${(after / 1048576).toFixed(1)} MB with brotli`);
