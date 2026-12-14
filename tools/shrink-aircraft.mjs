/**
 * The aircraft (public/assets/models/aircraft/*.glb) came with 1024 px textures: 14 of them on the
 * Red Robin alone (1.2 MB to download, ~56 MB of GPU memory). Planes are never big on screen, so
 * they are resized to at most 512 px as WebP. Safe to re-run: smaller textures are left alone.
 * `node tools/shrink-aircraft.mjs`
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { textureCompress } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import sharp from 'sharp';

const DIR = 'public/assets/models/aircraft';
await MeshoptDecoder.ready;
await MeshoptEncoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });
for (const name of await readdir(DIR)) {
  if (!name.endsWith('.glb')) continue;
  const file = join(DIR, name);
  const before = (await stat(file)).size;
  const doc = await io.read(file);
  await doc.transform(textureCompress({ encoder: sharp, targetFormat: 'webp', resize: [512, 512], quality: 80 }));
  await io.write(file, doc);
  console.log(`${name}: ${(before / 1024) | 0} KB → ${((await stat(file)).size / 1024) | 0} KB`);
}
