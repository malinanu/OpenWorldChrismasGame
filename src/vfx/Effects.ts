import type * as THREE from 'three';
import { loadWasm } from 'virtual:wasm-gz';
import type { EffekseerContext, EffekseerEffect } from '../vendor/effekseer/effekseer.js';
import wasmUrl from '../vendor/effekseer/effekseer.wasm?url';

/** The authored effects (public/assets/effects, from the EffekseerForWebGL samples, MIT). */
const FILES = {
  hit: { file: 'ToonHit.efkefc', scale: 0.22 },
  ko: { file: 'Blow1.efkefc', scale: 0.14 },
  heal: { file: 'Cure1.efkefc', scale: 0.5 },
} as const;
export type EffectName = keyof typeof FILES;

/**
 * Effekseer particle effects (https://github.com/effekseer/Effekseer) drawn into the game's own
 * WebGL context, after the scene. Loaded on first use (the fight zones, an ornament won), so the
 * start-up download doesn't grow; if anything fails, `play` just does nothing and the game's own
 * particles carry on alone.
 */
export class Effects {
  private ctx: EffekseerContext | null = null;
  private effects = new Map<EffectName, EffekseerEffect>();
  private loading: Promise<void> | null = null;
  private failed = false;

  constructor(private readonly renderer: THREE.WebGLRenderer) {}

  /** Start downloading the engine and effects (call when they'll soon be needed). */
  warm() {
    if (this.loading || this.failed) return;
    this.loading = this.load().catch((e) => {
      this.failed = true;
      console.warn('Effects unavailable:', e);
    });
  }

  private async load() {
    const [{ default: effekseer }, bytes] = await Promise.all([import('../vendor/effekseer/effekseer.js'), loadWasm('effekseer').catch(() => null)]);
    // The compressed download, unpacked, handed over as an in-memory file; else the plain .wasm.
    const url = bytes ? URL.createObjectURL(new Blob([bytes], { type: 'application/wasm' })) : wasmUrl;
    await new Promise<void>((resolve, reject) => effekseer.initRuntime(url, resolve, () => reject(new Error('Effekseer runtime failed'))));
    if (bytes) URL.revokeObjectURL(url);
    const ctx = effekseer.createContext();
    if (!ctx) throw new Error('Effekseer context failed');
    ctx.init(this.renderer.getContext(), { instanceMaxCount: 300, squareMaxCount: 4000 });
    const base = `${import.meta.env.BASE_URL}assets/effects/`;
    await Promise.all(
      (Object.keys(FILES) as EffectName[]).map(
        (name) =>
          new Promise<void>((resolve) => {
            const e = ctx.loadEffect(base + FILES[name].file, FILES[name].scale, () => resolve(), (reason, path) => {
              console.warn('Effect failed to load:', path, reason);
              resolve();
            });
            this.effects.set(name, e);
          }),
      ),
    );
    this.ctx = ctx;
  }

  /** Plays an effect at a point. Returns false when effects aren't ready (the caller's own particles still show). */
  play(name: EffectName, at: THREE.Vector3, yaw = 0, scale = 1): boolean {
    this.warm();
    const e = this.effects.get(name);
    if (!this.ctx || !e?.isLoaded) return false;
    const h = this.ctx.play(e, at.x, at.y, at.z);
    h?.setRotation(0, yaw, 0);
    if (scale !== 1) h?.setScale(scale, scale, scale);
    return !!h;
  }

  /** Steps and draws the effects over the frame just rendered with `camera`. */
  render(camera: THREE.Camera, dt: number) {
    if (!this.ctx) return;
    this.ctx.update(dt * 60);
    this.ctx.setProjectionMatrix(camera.projectionMatrix.elements);
    this.ctx.setCameraMatrix(camera.matrixWorldInverse.elements);
    this.ctx.draw();
    // Effekseer changed GL state behind three.js's back.
    this.renderer.resetState();
  }
}
