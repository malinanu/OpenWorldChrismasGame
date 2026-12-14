import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { buildCottage } from '../world/Cottages';

const BASE = `${import.meta.env.BASE_URL}assets/`;

/** Resolves a model id like "holiday/christmas_tree" to its URL. */
export function modelUrl(id: string): string {
  if (/\.(glb|gltf)$/.test(id)) return `${BASE}models/${id}`;
  return `${BASE}models/${id}.gltf`;
}

// Many models share one texture atlas (KayKit's forest_texture.png, holiday_bits_texture.png...).
// three.js only reuses an image between glTF files through its global cache, so switch it on, and
// keep it to images: the glTF and .bin files themselves are parsed once and then not needed.
THREE.Cache.enabled = true;
function dropFileCache() {
  for (const k of Object.keys(THREE.Cache.files)) if (!k.startsWith('image')) THREE.Cache.remove(k);
}

const MAPS = ['map', 'normalMap', 'emissiveMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'alphaMap', 'bumpMap'] as const;
/** One Texture (one GPU upload) per shared image, whichever model it came with. */
const shared = new WeakMap<object, THREE.Texture[]>();
function shareTextures(root: THREE.Object3D) {
  const same = (a: THREE.Texture, b: THREE.Texture) =>
    a.flipY === b.flipY && a.colorSpace === b.colorSpace && a.wrapS === b.wrapS && a.wrapT === b.wrapT && a.channel === b.channel && a.magFilter === b.magFilter && a.minFilter === b.minFilter && a.offset.equals(b.offset) && a.repeat.equals(b.repeat);
  root.traverse((o) => {
    const mat = (o as THREE.Mesh).material;
    if (!mat) return;
    for (const m of Array.isArray(mat) ? mat : [mat]) {
      const rec = m as unknown as Record<string, THREE.Texture | null>;
      for (const key of MAPS) {
        const tex = rec[key];
        const img = tex?.image as object | undefined;
        if (!tex || !img) continue;
        let list = shared.get(img);
        if (!list) shared.set(img, (list = []));
        const canon = list.find((t) => t === tex || same(t, tex));
        if (!canon) list.push(tex);
        else if (canon !== tex) rec[key] = canon;
      }
    }
  });
}

export function textureUrl(path: string): string {
  return `${BASE}textures/${path}`;
}

/**
 * Cached loader for glTF models and textures. Reports progress to an optional
 * callback so the loading screen can show a bar.
 */
export class AssetLoader {
  private readonly manager = new THREE.LoadingManager();
  // Models are meshopt-compressed by tools/optimize-assets.mjs.
  private readonly gltf = new GLTFLoader(this.manager).setMeshoptDecoder(MeshoptDecoder);
  private readonly tex = new THREE.TextureLoader(this.manager);
  private readonly gltfCache = new Map<string, Promise<GLTF>>();
  private readonly texCache = new Map<string, Promise<THREE.Texture>>();

  onProgress?: (loaded: number, total: number) => void;

  constructor() {
    this.manager.onProgress = (_url, loaded, total) => this.onProgress?.(loaded, total);
  }

  /** Load a glTF by model id (e.g. "forest/Tree_1_A_Color1") or path ending in .glb. */
  model(id: string): Promise<GLTF> {
    const url = modelUrl(id);
    let p = this.gltfCache.get(url);
    if (!p && id.startsWith('proc/cottage_')) {
      // Built in code (src/world/Cottages.ts): nothing to download.
      p = buildCottage(Number(id.slice('proc/cottage_'.length)), this).then((scene) => ({ scene, scenes: [scene], animations: [] }) as unknown as GLTF);
      this.gltfCache.set(url, p);
    }
    if (!p) {
      p = this.gltf.loadAsync(url).then((g) => {
        dropFileCache();
        shareTextures(g.scene);
        g.scene.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh) {
            m.castShadow = true;
            m.receiveShadow = true;
          }
        });
        return g;
      });
      p.catch(() => this.gltfCache.delete(url));
      this.gltfCache.set(url, p);
    }
    return p;
  }

  /** A fresh clone of a (non-skinned) model's scene; geometry and materials are shared. */
  async instance(id: string): Promise<THREE.Object3D> {
    const g = await this.model(id);
    return g.scene.clone(true);
  }

  texture(path: string, srgb = true): Promise<THREE.Texture> {
    const url = textureUrl(path);
    let p = this.texCache.get(url);
    if (!p) {
      p = this.tex.loadAsync(url).then((t) => {
        if (srgb) t.colorSpace = THREE.SRGBColorSpace;
        return t;
      });
      this.texCache.set(url, p);
    }
    return p;
  }
}

export const assets = new AssetLoader();
