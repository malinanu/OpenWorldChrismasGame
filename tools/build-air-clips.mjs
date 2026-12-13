/**
 * Builds animations/Frostvale_Air.glb: the pilot's seated pose (and waving from the deck),
 * loaded only when someone flies. The clips come from the Rig_Medium_Simulation pack already in
 * the repo (KayKit Character Animations, CC0).
 *
 *   node tools/build-air-clips.mjs
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Logger, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression } from '@gltf-transform/extensions';
import { dedup, prune, resample } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';

const ROOT = 'public/assets/models/animations';
const OUT = join(ROOT, 'Frostvale_Air.glb');
/** Clip names in each source file. */
const CLIPS = {
  [join(ROOT, 'Rig_Medium_Simulation.glb')]: ['Sit_Chair_Idle'],
};

await MeshoptDecoder.ready;
await MeshoptEncoder.ready;
const io = new NodeIO()
  .setLogger(new Logger(Logger.Verbosity.WARN))
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });

const base = await io.read(join(ROOT, 'Rig_Medium_MovementBasic.glb'));
const root = base.getRoot();
for (const a of root.listAnimations()) a.dispose(); // keep our rig, none of its clips
const byName = new Map(root.listNodes().map((n) => [n.getName(), n]));
const copyAcc = (a) =>
  base.createAccessor(a.getName()).setType(a.getType()).setArray(a.getArray().slice()).setNormalized(a.getNormalized()).setBuffer(root.listBuffers()[0]);

const have = new Set();
for (const [file, wanted] of Object.entries(CLIPS)) {
  const src = await io.read(file);
  for (const anim of src.getRoot().listAnimations()) {
    const name = anim.getName();
    if (!wanted.includes(name) || have.has(name)) continue;
    have.add(name);
    const out = base.createAnimation(name);
    for (const ch of anim.listChannels()) {
      const target = byName.get(ch.getTargetNode()?.getName());
      if (!target) continue; // IK / control helper bones
      const s = ch.getSampler();
      const sampler = base.createAnimationSampler().setInput(copyAcc(s.getInput())).setOutput(copyAcc(s.getOutput())).setInterpolation(s.getInterpolation());
      out.addSampler(sampler).addChannel(base.createAnimationChannel().setTargetNode(target).setTargetPath(ch.getTargetPath()).setSampler(sampler));
    }
  }
}
const missing = Object.values(CLIPS).flat().filter((n) => !have.has(n));
if (missing.length) throw new Error(`Clips not found: ${missing.join(', ')}`);
// Only the skeleton's node names matter to three.js; drop the preview mesh.
for (const node of root.listNodes()) {
  node.setMesh(null);
  node.setSkin(null);
}
await base.transform(prune(), resample({ tolerance: 1e-4 }), dedup());
base.createExtension(EXTMeshoptCompression).setRequired(true).setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
await io.write(OUT, base);
console.log(`clips: ${[...have].join(' ')}\n-> ${OUT} ${((await stat(OUT)).size / 1e3).toFixed(0)} KB`);
