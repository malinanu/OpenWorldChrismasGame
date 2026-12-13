/**
 * Builds the villagers' navigation mesh (Recast) off the main thread, so the game never freezes
 * while it's computed. Receives the walkable ground and the solid shapes as triangle soup, sends
 * back the finished mesh as bytes.
 */
import { exportNavMesh, init } from '@recast-navigation/core';
import { generateSoloNavMesh } from '@recast-navigation/generators';

export interface NavMeshJob {
  /** Recast's WebAssembly, compiled on the main thread (null: let it fetch its own). */
  module: WebAssembly.Module | null;
  positions: Float32Array;
  indices: Uint32Array;
}

self.onmessage = async (e: MessageEvent<NavMeshJob>) => {
  const { module, positions, indices } = e.data;
  try {
    const { default: factory } = await import('@recast-navigation/wasm/wasm');
    const options = module
      ? {
          // Hand Recast the compiled module instead of letting it fetch its own .wasm.
          instantiateWasm(imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) {
            void WebAssembly.instantiate(module, imports).then((i) => done(i, module));
            return {};
          },
        }
      : undefined;
    await init((() => (factory as unknown as (o?: object) => Promise<unknown>)(options)) as unknown as typeof factory);
    const cs = 0.3;
    const ch = 0.15;
    const { success, navMesh } = generateSoloNavMesh(positions, indices, {
      cs,
      ch,
      walkableSlopeAngle: 40,
      walkableHeight: Math.ceil(1.8 / ch),
      walkableClimb: Math.floor(0.5 / ch),
      walkableRadius: Math.ceil(0.45 / cs),
      maxEdgeLen: 12 / cs,
      maxSimplificationError: 1.3,
      minRegionArea: 8,
      mergeRegionArea: 20,
      maxVertsPerPoly: 6,
      detailSampleDist: cs * 6,
      detailSampleMaxError: ch,
    });
    if (!success || !navMesh) throw new Error('navmesh generation failed');
    const data = exportNavMesh(navMesh);
    (self as unknown as Worker).postMessage({ data }, [data.buffer]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ error: String(err) });
  }
};
